/**
 * MCP Gateway — first-class tool boundary via Model Context Protocol (ADR-004, ADR-008).
 *
 * Connects to MCP servers with the official SDK, discovers tools, maps them
 * into `ToolDefinition`s (source=mcp) with a LOCALLY configured risk level,
 * and executes already-authorized calls. It does not authorize anything.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JsonValue, RiskLevel } from "../core/types.js";
import { silentLogger, type Logger } from "../observability/logger.js";
import type { ToolExecutionOutput, ToolExecutor } from "../tools/orchestrator.js";
import type { ToolDefinition, ToolRegistry } from "../tools/registry.js";

/**
 * Placeholder risk for MCP tools the local config does not classify. Such tools
 * are also marked `riskClassified: false` and are denied at every autonomy level.
 */
export const DEFAULT_UNCLASSIFIED_MCP_RISK: RiskLevel = 4;

export type McpTransportConfig =
  | {
      kind: "stdio";
      command: string;
      args?: string[];
      /** Explicit env for the child. Defaults to the SDK's minimal safe env (no secrets inherited). */
      env?: Record<string, string>;
      cwd?: string;
    }
  | {
      /** Injected transport (e.g. SDK InMemoryTransport in tests). */
      kind: "custom";
      create: () => Transport;
    };

export interface McpServerConfig {
  /** Local id for this server, e.g. "vanta-time". */
  id: string;
  transport: McpTransportConfig;
  /** Local risk classification per tool name. Unlisted tools get `defaultRisk`. */
  toolRisk?: Record<string, RiskLevel>;
  /** Risk for unclassified tools. Default: LEVEL 4. */
  defaultRisk?: RiskLevel;
  /** Local, explicit idempotency declaration per tool name (ADR-014 D6). Unlisted → false. */
  toolIdempotent?: Record<string, boolean>;
}

/** Back-compat alias from Phase 0. */
export type McpServerRef = Pick<McpServerConfig, "id"> & { label?: string };

export interface McpToolCallRequest {
  serverId: string;
  toolName: string;
  args: Record<string, JsonValue>;
}

export interface McpToolCallResult {
  isError: boolean;
  content: string;
  structured?: JsonValue;
}

export interface McpGateway {
  connect(config: McpServerConfig): Promise<void>;
  listTools(serverId: string): Promise<ToolDefinition[]>;
  callTool(
    request: McpToolCallRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<McpToolCallResult>;
  /** Close one server, or all when omitted. */
  close(serverId?: string): Promise<void>;
}

interface Connection {
  config: McpServerConfig;
  client: Client;
}

export class SdkMcpGateway implements McpGateway, ToolExecutor {
  private readonly connections = new Map<string, Connection>();

  constructor(private readonly logger: Logger = silentLogger) {}

  async connect(config: McpServerConfig): Promise<void> {
    if (this.connections.has(config.id)) {
      throw new Error(`MCP server "${config.id}" is already connected`);
    }
    const transport: Transport =
      config.transport.kind === "stdio"
        ? new StdioClientTransport({
            command: config.transport.command,
            args: config.transport.args,
            env: config.transport.env,
            cwd: config.transport.cwd,
            stderr: "inherit",
          })
        : config.transport.create();

    const client = new Client({ name: "vanta-agent-os", version: "0.1.0" });
    const started = Date.now();
    await client.connect(transport);
    this.connections.set(config.id, { config, client });
    this.logger.info("mcp.connected", {
      status: "connected",
      latencyMs: Date.now() - started,
      fields: { serverId: config.id, transport: config.transport.kind },
    });
  }

  async listTools(serverId: string): Promise<ToolDefinition[]> {
    const { config, client } = this.get(serverId);
    const defaultRisk = config.defaultRisk ?? DEFAULT_UNCLASSIFIED_MCP_RISK;
    const out: ToolDefinition[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      for (const t of page.tools) {
        out.push({
          name: t.name,
          description: t.description ?? "",
          parameters: t.inputSchema as JsonValue,
          riskLevel: config.toolRisk?.[t.name] ?? defaultRisk,
          riskClassified: config.toolRisk?.[t.name] !== undefined,
          idempotent: config.toolIdempotent?.[t.name] === true,
          source: "mcp",
          mcpServerId: serverId,
          mcpToolName: t.name,
          annotations: t.annotations ? (t.annotations as Record<string, JsonValue>) : undefined,
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  /** Discover a server's tools and register them. Returns registered definitions. */
  async registerTools(serverId: string, registry: ToolRegistry): Promise<ToolDefinition[]> {
    const tools = await this.listTools(serverId);
    for (const t of tools) registry.register(t);
    this.logger.info("mcp.tools_registered", {
      fields: {
        serverId,
        tools: tools.map((t) => ({ name: t.name, risk: t.riskLevel, classified: t.riskClassified ?? false })),
      },
    });
    return tools;
  }

  async callTool(
    request: McpToolCallRequest,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<McpToolCallResult> {
    const { client } = this.get(request.serverId);
    const result = await client.callTool({ name: request.toolName, arguments: request.args }, undefined, {
      signal: options.signal,
      timeout: options.timeoutMs,
    });
    return normalizeCallResult(result as Record<string, unknown>);
  }

  /** The gateway marks the dispatch point itself, right before the MCP request is sent. */
  readonly reportsDispatch = true;

  /** ToolExecutor implementation (called by the orchestrator AFTER authorization). */
  async execute(
    tool: ToolDefinition,
    args: Record<string, JsonValue>,
    options: { signal: AbortSignal; timeoutMs: number; onDispatch?: () => void },
  ): Promise<ToolExecutionOutput> {
    if (tool.source !== "mcp" || !tool.mcpServerId) {
      throw new Error(`tool "${tool.name}" is not an MCP tool`);
    }
    // Pre-dispatch checks: failures here are known "not sent".
    this.get(tool.mcpServerId);
    if (options.signal.aborted) throw new Error("aborted before dispatch");
    options.onDispatch?.();
    return this.callTool(
      { serverId: tool.mcpServerId, toolName: tool.mcpToolName ?? tool.name, args },
      options,
    );
  }

  async close(serverId?: string): Promise<void> {
    const ids = serverId ? [serverId] : [...this.connections.keys()];
    for (const id of ids) {
      const conn = this.connections.get(id);
      if (!conn) continue;
      this.connections.delete(id);
      try {
        await conn.client.close();
      } catch (err) {
        this.logger.warn("mcp.close_failed", { error: (err as Error).message, fields: { serverId: id } });
      }
    }
  }

  private get(serverId: string): Connection {
    const conn = this.connections.get(serverId);
    if (!conn) throw new Error(`MCP server "${serverId}" is not connected`);
    return conn;
  }
}

/** Flatten MCP content blocks to text; keep structuredContent if present. */
export function normalizeCallResult(result: Record<string, unknown>): McpToolCallResult {
  const blocks = Array.isArray(result.content) ? (result.content as Array<Record<string, unknown>>) : [];
  const parts = blocks.map((b) =>
    b.type === "text" && typeof b.text === "string" ? b.text : `[${String(b.type)} content omitted]`,
  );
  if (blocks.length === 0 && "toolResult" in result) {
    parts.push(JSON.stringify(result.toolResult));
  }
  const out: McpToolCallResult = { isError: result.isError === true, content: parts.join("\n") };
  if (result.structuredContent !== undefined) out.structured = result.structuredContent as JsonValue;
  return out;
}

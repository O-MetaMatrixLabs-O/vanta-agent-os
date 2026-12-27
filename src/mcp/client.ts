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
import {
  MCP_MAX_LIST_PAGES,
  MCP_MAX_TOOL_OUTPUT_BYTES,
  MCP_MAX_TOOLS_TOTAL,
} from "./config.js";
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
  /** Stage M3: per-server call timeout cap; effective timeout is min(caller timeout, this). */
  callTimeoutMs?: number;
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
  transport: Transport;
  /** Child pid for stdio transports (captured while connected), for exit-hook cleanup. */
  pid: number | null;
  stderrBytes: number;
  /** Tail of the per-server call chain: at most 1 in-flight call per server (MCP-D9). */
  tail: Promise<void>;
}

// ---------------------------------------------------------------------------
// Stage M3 (ADR-019): exit-hook cleanup of stdio children.
// ---------------------------------------------------------------------------

const liveChildren = new Set<number>();
let exitHookInstalled = false;

function killLiveChildren(): void {
  for (const pid of liveChildren) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  liveChildren.clear();
}

/**
 * Install idempotent process-exit cleanup that SIGKILLs any still-tracked stdio
 * children. 'exit' handlers must be synchronous, so this is a direct kill.
 * Returns a function that removes the hook (for tests).
 */
export function installMcpExitCleanup(): () => void {
  if (!exitHookInstalled) {
    process.on("exit", killLiveChildren);
    exitHookInstalled = true;
  }
  return () => {
    if (exitHookInstalled) {
      process.off("exit", killLiveChildren);
      exitHookInstalled = false;
    }
  };
}

/** Number of stdio children currently tracked for exit cleanup (tests). */
export function trackedMcpChildCount(): number {
  return liveChildren.size;
}

export class McpDiscoveryLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpDiscoveryLimitError";
  }
}

const TRUNCATION_MARKER = "…[truncated]";

/** Truncate a UTF-8 string so that the result (including the marker) is <= maxBytes. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER);
  let end = Math.max(0, maxBytes - markerBytes);
  // Do not split a multi-byte sequence: back up over continuation bytes.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8") + TRUNCATION_MARKER, truncated: true };
}

function stdioPid(transport: Transport): number | null {
  const pid = (transport as { pid?: number | null }).pid;
  return typeof pid === "number" ? pid : null;
}

export class SdkMcpGateway implements McpGateway, ToolExecutor {
  private readonly connections = new Map<string, Connection>();
  /** Stage M3: transports whose connect is still in progress, so a startup timeout can kill the child. */
  private readonly pending = new Map<string, { transport: Transport; client: Client }>();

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
            stderr: "pipe",
          })
        : config.transport.create();

    // Stage M3: capture child stderr into a bounded counter; never inherit it
    // onto the parent's stderr and never log its content.
    const stderrCounter = { bytes: 0 };
    const errStream = (transport as { stderr?: { on(ev: "data", cb: (c: unknown) => void): void } | null }).stderr;
    if (config.transport.kind === "stdio" && errStream) {
      errStream.on("data", (chunk) => {
        stderrCounter.bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : ((chunk as { length?: number }).length ?? 0);
      });
    }

    const client = new Client({ name: "vanta-agent-os", version: "0.1.0" });
    const started = Date.now();
    this.pending.set(config.id, { transport, client });
    try {
      await client.connect(transport);
      if (this.pending.get(config.id)?.transport !== transport) {
        // Aborted by abortPending() while connecting.
        throw new Error('MCP server "' + config.id + '" connect was aborted');
      }
    } catch (err) {
      // Stage M3: never leak a child spawned by a failed connect.
      const pid = stdioPid(transport);
      try {
        await transport.close();
      } catch {
        // best effort
      }
      if (pid !== null) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
        liveChildren.delete(pid);
      }
      if (stderrCounter.bytes > 0) {
        this.logger.warn("mcp.server_stderr", { fields: { serverId: config.id, stderrBytes: stderrCounter.bytes } });
      }
      throw err;
    } finally {
      if (this.pending.get(config.id)?.transport === transport) this.pending.delete(config.id);
    }
    const pid = config.transport.kind === "stdio" ? stdioPid(transport) : null;
    if (pid !== null) liveChildren.add(pid);
    this.connections.set(config.id, { config, client, transport, pid, stderrBytes: 0, tail: Promise.resolve() });
    const conn = this.connections.get(config.id)!;
    Object.defineProperty(conn, "stderrBytes", { get: () => stderrCounter.bytes, enumerable: true });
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
    let pages = 0;
    const seenCursors = new Set<string>();
    do {
      pages++;
      if (pages > MCP_MAX_LIST_PAGES) {
        throw new McpDiscoveryLimitError('MCP server "' + serverId + '" exceeded ' + MCP_MAX_LIST_PAGES + " tools/list pages");
      }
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
      if (out.length > MCP_MAX_TOOLS_TOTAL) {
        throw new McpDiscoveryLimitError('MCP server "' + serverId + '" exceeded ' + MCP_MAX_TOOLS_TOTAL + " tools");
      }
      cursor = page.nextCursor;
      if (cursor !== undefined && cursor !== null) {
        if (seenCursors.has(cursor)) {
          throw new McpDiscoveryLimitError('MCP server "' + serverId + '" repeated a tools/list cursor (loop)');
        }
        seenCursors.add(cursor);
      }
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
    const conn = this.get(request.serverId);
    // MCP-D9: at most 1 in-flight call per server; later calls wait in arrival order.
    const previous = conn.tail;
    let release!: () => void;
    conn.tail = new Promise<void>((r) => {
      release = r;
    });
    await previous;
    try {
      const cap = conn.config.callTimeoutMs;
      const timeout =
        cap === undefined ? options.timeoutMs : options.timeoutMs === undefined ? cap : Math.min(options.timeoutMs, cap);
      const result = await conn.client.callTool({ name: request.toolName, arguments: request.args }, undefined, {
        signal: options.signal,
        ...(timeout !== undefined ? { timeout } : {}),
      });
      return capToolOutput(normalizeCallResult(result as Record<string, unknown>));
    } finally {
      release();
    }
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
    // Stage M3: wait for the per-server slot BEFORE marking dispatch, so time
    // spent queued behind another call is never mistaken for a sent request.
    const release = await this.acquireSlot(tool.mcpServerId);
    try {
      if (options.signal.aborted) throw new Error("aborted before dispatch");
      options.onDispatch?.();
      return await this.callToolLocked(
        { serverId: tool.mcpServerId, toolName: tool.mcpToolName ?? tool.name, args },
        options,
      );
    } finally {
      release();
    }
  }

  private async acquireSlot(serverId: string): Promise<() => void> {
    const conn = this.get(serverId);
    const previous = conn.tail;
    let release!: () => void;
    conn.tail = new Promise<void>((r) => {
      release = r;
    });
    await previous;
    return release;
  }

  /** callTool body without queueing (caller holds the per-server slot). */
  private async callToolLocked(
    request: McpToolCallRequest,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<McpToolCallResult> {
    const conn = this.get(request.serverId);
    const cap = conn.config.callTimeoutMs;
    const timeout =
      cap === undefined ? options.timeoutMs : options.timeoutMs === undefined ? cap : Math.min(options.timeoutMs, cap);
    const result = await conn.client.callTool({ name: request.toolName, arguments: request.args }, undefined, {
      signal: options.signal,
      ...(timeout !== undefined ? { timeout } : {}),
    });
    return capToolOutput(normalizeCallResult(result as Record<string, unknown>));
  }

  /** Captured child stderr byte count (content is never retained or logged). */
  stderrByteCount(serverId: string): number {
    return this.connections.get(serverId)?.stderrBytes ?? 0;
  }

  /** Stage M3: abort and kill a connect that is still in progress (startup timeout). */
  async abortPending(serverId: string): Promise<void> {
    const p = this.pending.get(serverId);
    if (!p) return;
    this.pending.delete(serverId);
    const pid = stdioPid(p.transport);
    try {
      await p.client.close();
    } catch {
      // best effort
    }
    try {
      await p.transport.close();
    } catch {
      // best effort
    }
    if (pid !== null) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
      liveChildren.delete(pid);
    }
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
      if (conn.pid !== null) {
        try {
          process.kill(conn.pid, 0);
          // Still alive after close: force kill.
          process.kill(conn.pid, "SIGKILL");
        } catch {
          // gone
        }
        liveChildren.delete(conn.pid);
      }
    }
  }

  private get(serverId: string): Connection {
    const conn = this.connections.get(serverId);
    if (!conn) throw new Error(`MCP server "${serverId}" is not connected`);
    return conn;
  }
}

/**
 * Stage M3 (MCP-D10, MCP-D13): cap tool output at MCP_MAX_TOOL_OUTPUT_BYTES.
 * Text is truncated deterministically with a marker; oversized structured
 * content is dropped (replaced by nothing) rather than turning a known result
 * into an error.
 */
export function capToolOutput(result: McpToolCallResult): McpToolCallResult {
  const out: McpToolCallResult = { ...result };
  const t = truncateUtf8(out.content, MCP_MAX_TOOL_OUTPUT_BYTES);
  if (t.truncated) out.content = t.text;
  if (out.structured !== undefined) {
    let size = Infinity;
    try {
      size = Buffer.byteLength(JSON.stringify(out.structured) ?? "");
    } catch {
      size = Infinity;
    }
    if (size > MCP_MAX_TOOL_OUTPUT_BYTES) delete out.structured;
  }
  return out;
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

/**
 * MCP Stage M2 (ADR-019): turn a validated MCP config into the server list that
 * createSecuritySetup connects, discovers and registers BEFORE the registry is
 * sealed. Composition-root helper only: it never builds security state, never
 * registers tools itself, and never makes authorization decisions.
 *
 *  - Classification comes ONLY from the local "tools" map (MCP-D4). Server
 *    annotations are never consulted. A listed tool whose schema is not
 *    canonically representable is registered unclassified (denied).
 *  - Child env is ONLY the names listed in "envPassthrough", resolved from the
 *    parent env (envPassthrough-only; owner decision on PR #16). A listed name
 *    missing from the parent env is a startup failure for that server.
 *  - required: true (default) failures propagate and fail startup. required: false
 *    failures are logged as a warning and that server is skipped entirely
 *    (closed, nothing registered).
 *  - A bare tool name exposed by two servers fails startup before seal (MCP-D5).
 */

import type { JsonValue, RiskLevel } from "../core/types.js";
import type { Logger } from "../observability/logger.js";
import { canonicalize } from "../security/canonicalization.js";
import type { ToolDefinition, ToolRegistry } from "../tools/registry.js";
import { installMcpExitCleanup, SdkMcpGateway, type McpServerConfig } from "./client.js";
import { MCP_MAX_TOOLS_TOTAL } from "./config.js";
import type { McpConfig, McpConfiguredServer } from "./config.js";
import { timeServerStdioConfig } from "./servers/time-server-config.js";

export class McpStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpStartupError";
  }
}

interface ServerPolicy {
  readonly required: boolean;
  readonly tools: McpConfiguredServer["tools"];
  /** Stage M3: budget for connect + initialize + discovery. */
  readonly startupTimeoutMs: number;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Resolve envPassthrough names from the parent env. Never copies other variables. */
export function resolvePassthroughEnv(names: readonly string[], parentEnv: NodeJS.ProcessEnv, serverId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = hasOwn(parentEnv, name) ? parentEnv[name] : undefined;
    if (value === undefined) {
      throw new McpStartupError('MCP server "' + serverId + '": envPassthrough variable "' + name + '" is not set');
    }
    out[name] = value;
  }
  return out;
}

/** Build gateway server configs for all ENABLED configured servers, in config order. */
export function buildMcpServerConfigs(
  config: McpConfig,
  parentEnv: NodeJS.ProcessEnv,
  logger?: Logger,
): { servers: McpServerConfig[]; policies: Map<string, ServerPolicy> } {
  const servers: McpServerConfig[] = [];
  const policies = new Map<string, ServerPolicy>();
  for (const s of config.servers) {
    if (!s.enabled) continue;
    let base: McpServerConfig;
    if (s.kind === "builtin") {
      base = { ...timeServerStdioConfig(), id: s.id };
    } else {
      base = {
        id: s.id,
        transport: {
          kind: "stdio",
          command: s.command,
          args: [...s.args],
          ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
          env: {},
        },
      };
      try {
        (base.transport as { env?: Record<string, string> }).env = resolvePassthroughEnv(s.envPassthrough, parentEnv, s.id);
      } catch (err) {
        if (s.required) throw err;
        logger?.warn("mcp.optional_server_skipped", { fields: { serverId: s.id, phase: "env" } });
        continue;
      }
    }
    const toolRisk: Record<string, RiskLevel> = {};
    const toolIdempotent: Record<string, boolean> = {};
    for (const [name, c] of Object.entries(s.tools)) {
      toolRisk[name] = c.riskLevel;
      toolIdempotent[name] = c.idempotent === true;
    }
    servers.push({ ...base, toolRisk, toolIdempotent });
    servers[servers.length - 1] = { ...servers[servers.length - 1]!, ...(s.callTimeoutMs !== undefined ? { callTimeoutMs: s.callTimeoutMs } : {}) };
    policies.set(s.id, { required: s.required, tools: s.tools, startupTimeoutMs: s.startupTimeoutMs });
  }
  return { servers, policies };
}

function schemaRepresentable(parameters: JsonValue): boolean {
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) return false;
  try {
    canonicalize(parameters);
    return true;
  } catch {
    return false;
  }
}

/**
 * Gateway used by the composition root for configured servers. Adds, before the
 * registry is sealed: optional-server skipping, schema hygiene, and a
 * cross-server bare tool-name collision check. Execution paths are inherited
 * unchanged from SdkMcpGateway.
 */
export class ConfiguredMcpGateway extends SdkMcpGateway {
  private readonly policies: Map<string, ServerPolicy>;
  private readonly log: Logger;
  private readonly skipped = new Set<string>();
  private readonly owners = new Map<string, string>();
  /** Stage M3: startup deadline per server, set when connect begins. */
  private readonly deadlines = new Map<string, number>();
  private discoveredTotal = 0;
  private readonly removeExitHook: () => void;

  constructor(logger: Logger, policies: Map<string, ServerPolicy>) {
    super(logger);
    this.log = logger;
    this.policies = policies;
    this.removeExitHook = installMcpExitCleanup();
  }

  private startupTimeout(id: string): number {
    return this.policies.get(id)?.startupTimeoutMs ?? 10_000;
  }

  /** Run a startup phase within the server's remaining startup budget. */
  private async withStartupBudget<T>(id: string, phase: string, work: () => Promise<T>): Promise<T> {
    const deadline = this.deadlines.get(id) ?? Date.now() + this.startupTimeout(id);
    const remaining = deadline - Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      if (remaining <= 0) throw new McpStartupError('MCP server "' + id + '" exceeded its startup timeout before ' + phase);
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new McpStartupError('MCP server "' + id + '" timed out during ' + phase + " (startupTimeoutMs)")),
            remaining,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private policy(id: string): ServerPolicy {
    return this.policies.get(id) ?? { required: true, tools: {}, startupTimeoutMs: 10_000 };
  }

  private async skipOrThrow(id: string, phase: string, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await this.abortPending(id);
    } catch {
      // best effort
    }
    try {
      await this.close(id);
    } catch {
      // best effort
    }
    if (this.policy(id).required) {
      throw new McpStartupError('MCP server "' + id + '" failed during ' + phase + ": " + message);
    }
    this.skipped.add(id);
    this.log.warn("mcp.optional_server_skipped", { fields: { serverId: id, phase } });
  }

  override async connect(config: McpServerConfig): Promise<void> {
    this.deadlines.set(config.id, Date.now() + this.startupTimeout(config.id));
    try {
      await this.withStartupBudget(config.id, "connect", () => super.connect(config));
    } catch (err) {
      // skipOrThrow closes the server; SdkMcpGateway also kills a child left by a failed connect.
      await this.skipOrThrow(config.id, "connect", err);
    }
  }

  override async close(serverId?: string): Promise<void> {
    await super.close(serverId);
    if (serverId === undefined) this.removeExitHook();
  }

  override async registerTools(serverId: string, registry: ToolRegistry): Promise<ToolDefinition[]> {
    if (this.skipped.has(serverId)) return [];
    let discovered: ToolDefinition[];
    try {
      discovered = await this.withStartupBudget(serverId, "discovery", () => this.listTools(serverId));
    } catch (err) {
      await this.skipOrThrow(serverId, "discovery", err);
      return [];
    }

    const local = new Set<string>();
    for (const t of discovered) {
      if (local.has(t.name)) {
        throw new McpStartupError('MCP server "' + serverId + '" listed tool "' + t.name + '" more than once');
      }
      local.add(t.name);
      const prev = this.owners.get(t.name);
      if (prev !== undefined && prev !== serverId) {
        throw new McpStartupError(
          'MCP tool name collision: "' + t.name + '" is exposed by both server "' + prev + '" and server "' + serverId + '"',
        );
      }
      const existing = registry.get(t.name);
      if (existing !== undefined) {
        throw new McpStartupError('MCP tool name collision: "' + t.name + '" is already registered');
      }
    }

    // Stage M3 (MCP-D10): total discovered tools across all servers is bounded.
    if (this.discoveredTotal + discovered.length > MCP_MAX_TOOLS_TOTAL) {
      await this.close(serverId);
      throw new McpStartupError(
        'MCP tool discovery exceeded ' + MCP_MAX_TOOLS_TOTAL + " tools in total (server " + JSON.stringify(serverId) + ")",
      );
    }
    this.discoveredTotal += discovered.length;

    const policy = this.policy(serverId);
    const out: ToolDefinition[] = [];
    for (const t of discovered) {
      const listed = hasOwn(policy.tools, t.name) ? policy.tools[t.name] : undefined;
      const classified = listed !== undefined && schemaRepresentable(t.parameters);
      const def: ToolDefinition = {
        ...t,
        riskLevel: classified ? listed!.riskLevel : 4,
        riskClassified: classified,
        idempotent: classified ? listed!.idempotent === true : false,
      };
      registry.register(def);
      this.owners.set(t.name, serverId);
      out.push(def);
    }
    this.log.info("mcp.tools_registered", {
      fields: {
        serverId,
        tools: out.map((t) => ({ name: t.name, risk: t.riskLevel, classified: t.riskClassified ?? false })),
      },
    });
    return out;
  }
}

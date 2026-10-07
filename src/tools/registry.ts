/**
 * Tool Registry — catalogs native and MCP-backed tools with risk levels.
 * The registry describes tools; it never executes or authorizes them.
 */

import type { JsonValue, RiskLevel } from "../core/types.js";

export interface ToolDefinition {
  /** Name exposed to the model (unique within the registry). */
  name: string;
  description: string;
  /** JSON Schema for arguments (MCP `inputSchema` for MCP tools). */
  parameters: JsonValue;
  /** Locally assigned risk level (never taken from the tool server's hints). */
  riskLevel: RiskLevel;
  /**
   * True only when a local config explicitly classified this tool. Unclassified
   * tools carry riskLevel 4 as a placeholder and are always denied (ADR-012).
   * Defaults to true for natively registered tools when omitted.
   */
  riskClassified?: boolean;
  /** Source: native built-in or MCP server. */
  source: "native" | "mcp";
  /** MCP server id (source=mcp). */
  mcpServerId?: string;
  /** Original MCP tool name on the server (source=mcp). */
  mcpToolName?: string;
  /** When true, tool is eligible for dry-run simulation. */
  supportsDryRun?: boolean;
  /**
   * Explicit declaration that re-running this tool with the same arguments is
   * safe (ADR-014 D6). Default false. NEVER inferred from risk level. Only
   * explicitly idempotent tools may be retried or re-run after interruption.
   */
  idempotent?: boolean;
  /** Informational server annotations (e.g. readOnlyHint). NOT trusted for authorization. */
  annotations?: Record<string, JsonValue>;
}

export interface ToolRegistry {
  register(tool: ToolDefinition): void;
  get(name: string): ToolDefinition | undefined;
  list(): ToolDefinition[];
  listByRisk(maxRisk: RiskLevel): ToolDefinition[];
}

export class DuplicateToolError extends Error {
  constructor(name: string) {
    super(`Tool "${name}" is already registered`);
    this.name = "DuplicateToolError";
  }
}

export class InMemoryToolRegistry implements ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  /** Throws DuplicateToolError on name collision (no silent shadowing). */
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) throw new DuplicateToolError(tool.name);
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  listByRisk(maxRisk: RiskLevel): ToolDefinition[] {
    return this.list().filter((t) => t.riskLevel <= maxRisk);
  }
}

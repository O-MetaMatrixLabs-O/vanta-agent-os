/**
 * Tool Registry — catalogs native and MCP-backed tools with risk levels.
 */

import type { JsonValue, RiskLevel } from "../core/types.js";

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema-like parameters object (opaque JsonValue in Phase 0). */
  parameters: JsonValue;
  riskLevel: RiskLevel;
  /** Source: native built-in or MCP server id. */
  source: "native" | "mcp";
  mcpServerId?: string;
  /** When true, tool is eligible for dry-run simulation. */
  supportsDryRun?: boolean;
}

/**
 * Registry of available tools. Does not execute tools.
 */
export interface ToolRegistry {
  register(tool: ToolDefinition): void;
  get(name: string): ToolDefinition | undefined;
  list(): ToolDefinition[];
  listByRisk(maxRisk: RiskLevel): ToolDefinition[];
}

export class InMemoryToolRegistry implements ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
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

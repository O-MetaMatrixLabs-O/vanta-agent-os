/**
 * MCP Gateway — first-class tool boundary via Model Context Protocol.
 * Phase 0: interface stubs only. No real MCP connections.
 */

import type { JsonValue } from "../core/types.js";
import type { ToolDefinition } from "../tools/registry.js";

export interface McpServerRef {
  id: string;
  /** Transport hint (stdio, sse, http) — opaque string in Phase 0. */
  transport: string;
  /** Display / config label. */
  label?: string;
}

export interface McpToolCallRequest {
  serverId: string;
  toolName: string;
  args: Record<string, JsonValue>;
}

export interface McpToolCallResult {
  ok: boolean;
  content?: JsonValue;
  error?: string;
}

/**
 * McpGateway connects to MCP servers and surfaces their tools.
 */
export interface McpGateway {
  connect(server: McpServerRef): Promise<void>;
  disconnect(serverId: string): Promise<void>;
  listTools(serverId: string): Promise<ToolDefinition[]>;
  callTool(request: McpToolCallRequest): Promise<McpToolCallResult>;
}

/** Stub gateway — all methods throw until Phase 1 / Phase 2. */
export class StubMcpGateway implements McpGateway {
  async connect(_server: McpServerRef): Promise<void> {
    throw new Error("StubMcpGateway.connect: not implemented until Phase 1+");
  }

  async disconnect(_serverId: string): Promise<void> {
    throw new Error("StubMcpGateway.disconnect: not implemented until Phase 1+");
  }

  async listTools(_serverId: string): Promise<ToolDefinition[]> {
    throw new Error("StubMcpGateway.listTools: not implemented until Phase 1+");
  }

  async callTool(_request: McpToolCallRequest): Promise<McpToolCallResult> {
    throw new Error("StubMcpGateway.callTool: not implemented until Phase 2");
  }
}

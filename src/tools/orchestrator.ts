/**
 * Tool Orchestrator — invokes tools only after PermissionEngine approval.
 */

import type { JsonValue } from "../core/types.js";
import type { TaskId } from "../core/task.js";
import type { PermissionEngine } from "./permissions.js";
import type { ToolRegistry } from "./registry.js";

export interface ToolInvocationRequest {
  taskId: TaskId;
  toolName: string;
  args: Record<string, JsonValue>;
  dryRun: boolean;
}

export interface ToolInvocationResult {
  ok: boolean;
  toolName: string;
  output?: JsonValue;
  error?: string;
  /** True when result was simulated under dry-run. */
  dryRun: boolean;
}

/**
 * Orchestrates lookup → permission → invoke (native or MCP).
 * Phase 0: interface + stub that always fails closed.
 */
export interface ToolOrchestrator {
  invoke(request: ToolInvocationRequest): Promise<ToolInvocationResult>;
}

export class StubToolOrchestrator implements ToolOrchestrator {
  constructor(
    private readonly registry: ToolRegistry,
    private readonly permissions: PermissionEngine,
  ) {}

  async invoke(request: ToolInvocationRequest): Promise<ToolInvocationResult> {
    const tool = this.registry.get(request.toolName);
    if (!tool) {
      return {
        ok: false,
        toolName: request.toolName,
        error: `unknown tool: ${request.toolName}`,
        dryRun: request.dryRun,
      };
    }

    // Permission check is mandatory even in the stub.
    const decision = await this.permissions.evaluate({
      taskId: request.taskId,
      toolName: request.toolName,
      riskLevel: tool.riskLevel,
      autonomyLevel: 0,
      dryRun: request.dryRun,
    });

    if (decision.kind === "deny") {
      return {
        ok: false,
        toolName: request.toolName,
        error: decision.reason,
        dryRun: request.dryRun,
      };
    }

    if (decision.kind === "require_approval") {
      return {
        ok: false,
        toolName: request.toolName,
        error: `approval required: ${decision.reason}`,
        dryRun: request.dryRun,
      };
    }

    // Phase 0: no real execution.
    return {
      ok: false,
      toolName: request.toolName,
      error: "StubToolOrchestrator: execution not implemented until Phase 2",
      dryRun: request.dryRun,
    };
  }
}

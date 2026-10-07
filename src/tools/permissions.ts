/**
 * Permission Engine — owns authorization.
 * The model never self-authorizes; every tool call passes through here.
 */

import type { AutonomyLevel, RiskLevel } from "../core/types.js";
import type { TaskId } from "../core/task.js";

export type PermissionDecisionKind = "allow" | "deny" | "require_approval";

export interface PermissionRequest {
  taskId: TaskId;
  toolName: string;
  riskLevel: RiskLevel;
  /** Autonomy level currently configured for the agent. */
  autonomyLevel: AutonomyLevel;
  dryRun: boolean;
  /** Optional human-readable rationale from planner. */
  rationale?: string;
}

export interface PermissionDecision {
  kind: PermissionDecisionKind;
  reason: string;
  /** If require_approval, who must approve. */
  approverHint?: string;
}

/**
 * PermissionEngine evaluates tool invocations against autonomy and policy.
 */
export interface PermissionEngine {
  evaluate(request: PermissionRequest): Promise<PermissionDecision>;
}

/**
 * Stub policy: dry-run always allow; otherwise require approval unless
 * riskLevel <= autonomyLevel. Real policy tables arrive in Phase 2+.
 */
export class StubPermissionEngine implements PermissionEngine {
  async evaluate(request: PermissionRequest): Promise<PermissionDecision> {
    if (request.dryRun) {
      return {
        kind: "allow",
        reason: "dry-run mode: no side effects",
      };
    }
    if (request.riskLevel <= request.autonomyLevel) {
      return {
        kind: "allow",
        reason: `risk ${request.riskLevel} within autonomy level ${request.autonomyLevel}`,
      };
    }
    return {
      kind: "require_approval",
      reason: `risk ${request.riskLevel} exceeds autonomy level ${request.autonomyLevel}`,
      approverHint: "owner",
    };
  }
}

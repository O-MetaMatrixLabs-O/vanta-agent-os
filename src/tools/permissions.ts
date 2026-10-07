/**
 * Permission Engine — owns authorization (ADR-005, ADR-012).
 *
 * Deliberately independent: imports only core primitive types. It knows
 * nothing about models, providers, MCP, or how tools execute. The model's
 * request is an input to be judged, never a grant.
 */

import { isRiskLevel, type AutonomyLevel, type RiskLevel } from "../core/types.js";

export type PermissionDecisionKind = "allow" | "deny" | "require_approval";

/** Which rule produced the decision (stable strings for logs/tests). */
export type PermissionRule =
  | "denylist"
  | "not_in_allowlist"
  | "invalid_risk_level"
  | "risk_within_autonomy"
  | "risk_exceeds_autonomy";

export interface PermissionRequest {
  toolName: string;
  riskLevel: RiskLevel;
  /** Who proposed the call — informational only; never grants anything. */
  requestedBy: "model" | "user" | "system";
  dryRun: boolean;
  sessionId?: string;
}

export interface PermissionDecision {
  kind: PermissionDecisionKind;
  rule: PermissionRule;
  reason: string;
  /** If require_approval, who must approve. */
  approverHint?: string;
}

export interface PermissionEngine {
  evaluate(request: PermissionRequest): Promise<PermissionDecision>;
}

export interface PermissionPolicy {
  autonomyLevel: AutonomyLevel;
  /** If defined, only these tools can ever be allowed. */
  allowlist?: readonly string[];
  /** Always denied; wins over allowlist and autonomy. */
  denylist?: readonly string[];
}

/**
 * Deterministic policy, evaluated in order:
 *   1. denylist            → deny
 *   2. allowlist (if set)  → deny when tool not listed
 *   3. invalid risk level  → deny (fail closed)
 *   4. risk <= autonomy    → allow
 *   5. otherwise           → require_approval (no approval channel in Phase 1)
 * Dry-run does NOT bypass policy.
 */
export class PolicyPermissionEngine implements PermissionEngine {
  private readonly allow?: ReadonlySet<string>;
  private readonly deny: ReadonlySet<string>;

  constructor(private readonly policy: PermissionPolicy) {
    this.allow = policy.allowlist ? new Set(policy.allowlist) : undefined;
    this.deny = new Set(policy.denylist ?? []);
  }

  async evaluate(request: PermissionRequest): Promise<PermissionDecision> {
    return this.evaluateSync(request);
  }

  evaluateSync(request: PermissionRequest): PermissionDecision {
    const { toolName, riskLevel } = request;
    const autonomy = this.policy.autonomyLevel;

    if (this.deny.has(toolName)) {
      return { kind: "deny", rule: "denylist", reason: `tool "${toolName}" is on the denylist` };
    }
    if (this.allow && !this.allow.has(toolName)) {
      return { kind: "deny", rule: "not_in_allowlist", reason: `tool "${toolName}" is not on the allowlist` };
    }
    if (!isRiskLevel(riskLevel)) {
      return { kind: "deny", rule: "invalid_risk_level", reason: `tool "${toolName}" has no valid risk level` };
    }
    if (riskLevel <= autonomy) {
      return {
        kind: "allow",
        rule: "risk_within_autonomy",
        reason: `risk level ${riskLevel} <= autonomy level ${autonomy}`,
      };
    }
    return {
      kind: "require_approval",
      rule: "risk_exceeds_autonomy",
      reason: `risk level ${riskLevel} exceeds autonomy level ${autonomy}; human approval required`,
      approverHint: "owner",
    };
  }
}

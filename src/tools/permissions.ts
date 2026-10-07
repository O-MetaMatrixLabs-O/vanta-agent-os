/**
 * Permission Engine — the authoritative authorization boundary (ADR-005, ADR-012 rev. 2026-10-07).
 *
 * Deliberately independent: imports only core primitive types. It knows
 * nothing about models, providers, MCP, or how tools execute. A model's
 * request is an input to be judged, never a grant.
 *
 * Risk level (what a tool can do) and autonomy level (how much may run
 * without a human) are SEPARATE concepts. Risk LEVEL 0 never implies
 * authorization on its own.
 */

import { isRiskLevel, type AutonomyLevel, type RiskLevel } from "../core/types.js";

export type PermissionDecisionKind = "allow" | "deny" | "require_approval";

/** Which rule produced the decision (stable strings for logs/tests). */
export type PermissionRule =
  | "unknown_tool"
  | "denylist"
  | "not_in_allowlist"
  | "unclassified_tool"
  | "manual_confirmation_required"
  | "risk_within_autonomy"
  | "risk_exceeds_autonomy";

export interface PermissionRequest {
  toolName: string;
  /** False when the tool is not in the registry. Unknown tools are always denied. */
  registered: boolean;
  /**
   * Locally assigned risk. Must be present AND `riskClassified` true for a tool
   * to ever be allowed.
   */
  riskLevel?: RiskLevel;
  /** True only if a local config explicitly classified this tool's risk. */
  riskClassified: boolean;
  /** Who proposed the call. Informational only; never grants anything. */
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
 * Deterministic policy, first match wins:
 *   1. not in registry                 → deny (unknown_tool)
 *   2. on denylist                     → deny
 *   3. allowlist set and tool absent   → deny
 *   4. risk not locally classified     → deny (unclassified_tool), at EVERY autonomy level
 *   5. autonomy 0                      → require_approval (manual confirmation for every call)
 *   6. risk <= autonomy (autonomy ≥1)  → allow
 *   7. risk >  autonomy                → deny (no approval path for these in Phase 1)
 * Dry-run never bypasses policy.
 */
export class PolicyPermissionEngine implements PermissionEngine {
  private readonly allow?: ReadonlySet<string>;
  private readonly deny: ReadonlySet<string>;

  private readonly policy: Readonly<PermissionPolicy>;

  constructor(policy: PermissionPolicy) {
    // Defensive frozen copy (Stage 0): later mutation of the caller's object can
    // never change effective authority. Rules below are unchanged.
    this.policy = Object.freeze({
      autonomyLevel: policy.autonomyLevel,
      allowlist: policy.allowlist ? Object.freeze([...policy.allowlist]) : undefined,
      denylist: Object.freeze([...(policy.denylist ?? [])]),
    });
    this.allow = policy.allowlist ? new Set(policy.allowlist) : undefined;
    this.deny = new Set(policy.denylist ?? []);
  }

  async evaluate(request: PermissionRequest): Promise<PermissionDecision> {
    return this.evaluateSync(request);
  }

  evaluateSync(request: PermissionRequest): PermissionDecision {
    const { toolName, riskLevel } = request;
    const autonomy = this.policy.autonomyLevel;

    if (!request.registered) {
      return { kind: "deny", rule: "unknown_tool", reason: `tool "${toolName}" is not registered` };
    }
    if (this.deny.has(toolName)) {
      return { kind: "deny", rule: "denylist", reason: `tool "${toolName}" is on the denylist` };
    }
    if (this.allow && !this.allow.has(toolName)) {
      return { kind: "deny", rule: "not_in_allowlist", reason: `tool "${toolName}" is not on the allowlist` };
    }
    if (!request.riskClassified || !isRiskLevel(riskLevel)) {
      return {
        kind: "deny",
        rule: "unclassified_tool",
        reason: `tool "${toolName}" has no local risk classification; unclassified tools are always denied`,
      };
    }
    if (autonomy === 0) {
      return {
        kind: "require_approval",
        rule: "manual_confirmation_required",
        reason: `autonomy level 0 requires manual confirmation for every tool call (tool risk ${riskLevel})`,
        approverHint: "owner",
      };
    }
    if (riskLevel <= autonomy) {
      return {
        kind: "allow",
        rule: "risk_within_autonomy",
        reason: `risk level ${riskLevel} <= autonomy level ${autonomy}`,
      };
    }
    return {
      kind: "deny",
      rule: "risk_exceeds_autonomy",
      reason: `risk level ${riskLevel} exceeds autonomy level ${autonomy}`,
    };
  }
}

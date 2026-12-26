/**
 * Permission Engine — the authoritative authorization boundary (ADR-005, ADR-012 rev. 2026-10-07, ADR-017 Stage 2).
 *
 * Deliberately independent: imports only core primitive types. It knows
 * nothing about models, providers, MCP, canonicalization/crypto, or how tools
 * execute. A model's request is an input to be judged, never a grant.
 *
 * Risk level (what a tool can do), autonomy level (how much may run without a
 * human), approval (explicit human authorization for one exact attempt), and
 * provenance (where arguments came from) are SEPARATE concepts.
 */

import { isRiskLevel, type AutonomyLevel, type RiskLevel } from "../core/types.js";

export type PermissionDecisionKind = "allow" | "deny" | "require_approval" | "allow_with_approval";

/** Which rule produced the decision (stable strings for logs/tests). */
export type PermissionRule =
  | "unknown_tool"
  | "denylist"
  | "not_in_allowlist"
  | "unclassified_tool"
  | "manual_confirmation_required"
  | "risk_within_autonomy"
  | "risk_exceeds_autonomy"
  | "scoped_approval";

/** Stored approval candidate supplied as data (never trusted to decide). */
export interface ApprovalCandidate {
  readonly approvalId: string;
  /** PE recognizes only "GRANTED"; every other value fails closed. */
  readonly state: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly bindingHash: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
}

/** Recomputed evidence from current state (produced by src/security/approval-context.ts). */
export interface ApprovalEvidence {
  readonly taskId: string;
  readonly stepId: string;
  readonly attempt: number;
  /** null when args or schema cannot be canonically represented (not approvable). */
  readonly recomputedBindingHash: string | null;
  /** Flattened origin labels for eligibility checks (e.g. simulated:* restriction). */
  readonly provenanceLabels: readonly string[];
  /** Current timestamp from injected clock (ms). */
  readonly now: number;
}

export interface ApprovalContext {
  readonly candidate?: ApprovalCandidate;
  readonly evidence: ApprovalEvidence;
}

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
  /** Optional scoped-approval context (Stage 2). Supplied as data; PE decides. */
  readonly approval?: ApprovalContext;
}

export interface PermissionDecision {
  kind: PermissionDecisionKind;
  rule: PermissionRule;
  reason: string;
  /** If require_approval, who must approve. */
  approverHint?: string;
  /** If allow_with_approval, the matched approval's id. */
  approvalId?: string;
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
  /** Max risk eligible for scoped approval. Default 2, clamped to [0, 3]. Risk 4 is never approvable. */
  approvalMaxRisk?: number;
}

const DEFAULT_APPROVAL_MAX_RISK = 2 as const;
const APPROVAL_ABSOLUTE_MAX_RISK = 3 as const;
/** Non-overridable TTL cap (ADR-017: 24 hours max; Stage 2 D-6a). */
const MAX_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function clampApprovalMaxRisk(n: number | undefined): 0 | 1 | 2 | 3 {
  if (n === undefined) return DEFAULT_APPROVAL_MAX_RISK;
  if (!Number.isInteger(n)) throw new TypeError(`approvalMaxRisk must be an integer, got ${n}`);
  return Math.min(Math.max(n, 0), APPROVAL_ABSOLUTE_MAX_RISK) as 0 | 1 | 2 | 3;
}

/**
 * Deterministic policy, first match wins:
 *   1. not in registry                 → deny (unknown_tool)
 *   2. on denylist                     → deny
 *   3. allowlist set and tool absent   → deny
 *   4. risk not locally classified     → deny (unclassified_tool), at EVERY autonomy level
 *   5. autonomy 0                      → require_approval (manual confirmation for every call)
 *   6. risk <= autonomy (autonomy ≥1)  → allow (approval not consulted or consumed)
 *   7. risk >  autonomy                → deny (base decision unchanged in Stage 2)
 *   8. (when request.approval present and base is rule 5 or 7)
 *      eligibility (risk <= ceiling, risk != 4, !dryRun for risk > 0, no simulated:* provenance)
 *      + valid GRANTED candidate matching task/step/attempt/bindingHash and unexpired at now
 *                                      → allow_with_approval(approvalId)
 *      otherwise                       → base decision (fail closed)
 * Dry-run never bypasses policy. Hard denials always win.
 */
export class PolicyPermissionEngine implements PermissionEngine {
  private readonly allow?: ReadonlySet<string>;
  private readonly deny: ReadonlySet<string>;

  private readonly policy: Readonly<Omit<PermissionPolicy, "approvalMaxRisk"> & { readonly approvalMaxRisk: 0 | 1 | 2 | 3 }>;

  constructor(policy: PermissionPolicy) {
    // Defensive frozen copy (Stage 0 + Stage 2 D-2): later mutation of the
    // caller's object can never change effective authority or ceiling.
    this.policy = Object.freeze({
      autonomyLevel: policy.autonomyLevel,
      allowlist: policy.allowlist ? Object.freeze([...policy.allowlist]) : undefined,
      denylist: Object.freeze([...(policy.denylist ?? [])]),
      approvalMaxRisk: clampApprovalMaxRisk(policy.approvalMaxRisk),
    });
    this.allow = policy.allowlist ? new Set(policy.allowlist) : undefined;
    this.deny = new Set(policy.denylist ?? []);
  }

  async evaluate(request: PermissionRequest): Promise<PermissionDecision> {
    return this.evaluateSync(request);
  }

  evaluateSync(request: PermissionRequest): PermissionDecision {
    const base = this.evaluateBase(request);
    if (base.kind === "allow" || request.approval === undefined) {
      return base;
    }

    // Hard denials always win (step 5): unknown, denylist, not_in_allowlist, unclassified.
    if (base.rule !== "manual_confirmation_required" && base.rule !== "risk_exceeds_autonomy") {
      return base;
    }

    // Step 7: Approval eligibility (ceiling comes strictly from PE's own frozen policy).
    const riskLevel = request.riskLevel as RiskLevel;
    if (riskLevel === 4 || riskLevel > this.policy.approvalMaxRisk) {
      return base;
    }
    if (request.dryRun && riskLevel > 0) {
      return base;
    }

    const ctx = request.approval;
    const e = ctx?.evidence;
    if (!e || typeof e !== "object" || !Array.isArray(e.provenanceLabels)) {
      return notHonored(base, "approval_malformed");
    }
    if (e.provenanceLabels.some((l) => typeof l !== "string" || l.startsWith("simulated:"))) {
      return base;
    }

    // Step 8: Match and validate candidate approval (pure comparisons; fail closed).
    const c = ctx.candidate;
    if (!c || typeof c !== "object") {
      return notHonored(base, "approval_absent");
    }
    if (typeof c.approvalId !== "string" || c.approvalId.length === 0) {
      return notHonored(base, "approval_malformed");
    }
    if (c.state !== "GRANTED") {
      return notHonored(base, "approval_state");
    }
    if (!Number.isFinite(e.now) || !Number.isFinite(c.requestedAt) || !Number.isFinite(c.expiresAt)) {
      return notHonored(base, "approval_malformed");
    }
    // D-6a: non-overridable 24h TTL cap and positive lifetime.
    if (c.expiresAt <= c.requestedAt || c.expiresAt - c.requestedAt > MAX_APPROVAL_TTL_MS) {
      return notHonored(base, "approval_ttl_exceeded");
    }
    if (e.now >= c.expiresAt) {
      return notHonored(base, "approval_expired");
    }
    if (typeof e.taskId !== "string" || e.taskId.length === 0 || typeof e.stepId !== "string" || e.stepId.length === 0) {
      return notHonored(base, "approval_malformed");
    }
    // D-6c: attempt must be an integer >= 1.
    if (!Number.isInteger(e.attempt) || e.attempt < 1 || !Number.isInteger(c.attempt) || c.attempt < 1) {
      return notHonored(base, "approval_attempt_invalid");
    }
    if (c.taskId !== e.taskId || c.stepId !== e.stepId || c.attempt !== e.attempt) {
      return notHonored(base, "approval_identity");
    }
    if (e.recomputedBindingHash === null) {
      return notHonored(base, "approval_unrepresentable");
    }
    // D-6b: 64 lowercase hex SHA-256 hashes.
    if (typeof e.recomputedBindingHash !== "string" || !SHA256_HEX.test(e.recomputedBindingHash)) {
      return notHonored(base, "approval_malformed");
    }
    if (typeof c.bindingHash !== "string" || !SHA256_HEX.test(c.bindingHash)) {
      return notHonored(base, "approval_hash_malformed");
    }
    if (c.bindingHash !== e.recomputedBindingHash) {
      return notHonored(base, "approval_binding_mismatch");
    }

    return {
      kind: "allow_with_approval",
      rule: "scoped_approval",
      reason: `scoped approval "${c.approvalId}" matched for tool "${request.toolName}" (risk ${riskLevel} <= ceiling ${this.policy.approvalMaxRisk})`,
      approvalId: c.approvalId,
    };
  }

  private evaluateBase(request: PermissionRequest): PermissionDecision {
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

function notHonored(base: PermissionDecision, code: string): PermissionDecision {
  return { ...base, reason: `${base.reason}; approval not honored: ${code}` };
}

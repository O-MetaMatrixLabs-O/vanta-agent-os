/**
 * Minimal policy projection + fingerprint (Stage 1, ADR-017 rev 3 §5.4).
 *
 * "The policy fingerprint represents the minimal policy projection relevant to the
 * exact authorization decision being made." / "If changing policy could change
 * authorization for this exact operation, the approval must become invalid."
 *
 * DATA ONLY: this module derives a projection from the Stage 0 PolicySnapshot and the
 * sealed registry's ToolDefinition. It never evaluates policy, never returns a
 * decision, and constructs no security objects (no second setup path).
 * Dry-run is deliberately NOT part of the projection (ADR-017 decision 5).
 */

import type { AutonomyLevel, RiskLevel } from "../core/types.js";
import type { ToolDefinition } from "../tools/registry.js";
import { DOMAIN, domainHash, type PolicyFingerprint } from "./hashing.js";
import type { PolicySnapshot } from "./policy-snapshot.js";

export type ApprovalMaxRisk = 0 | 1 | 2 | 3;
/** Absolute v1 approval ceiling; risk 4 is never approvable in v1. */
export const APPROVAL_ABSOLUTE_MAX_RISK = 3 as const;

export interface PolicyProjection {
  readonly policyVersion: 1;
  readonly tool: {
    readonly name: string;
    readonly source: "native" | "mcp";
    readonly serverId: string | null;
    readonly serverToolName: string | null;
  };
  readonly toolRule: {
    readonly denylisted: boolean;
    readonly allowlistMode: "unrestricted" | "restricted";
    readonly allowlisted: boolean | null;
  };
  readonly classification: { readonly riskLevel: RiskLevel; readonly classified: boolean; readonly idempotent: boolean };
  readonly autonomy: { readonly level: AutonomyLevel };
  readonly approval: { readonly maxRisk: ApprovalMaxRisk };
  readonly globalRestrictions: {
    readonly approvalAbsoluteMaxRisk: 3;
    readonly riskFourApprovable: false;
    readonly unknownToolsDenied: true;
    readonly unclassifiedToolsDenied: true;
  };
}

export interface PolicyProjectionInput {
  /** Stage 0 frozen snapshot (data). */
  readonly policy: PolicySnapshot;
  /** From the sealed registry (read-only use). */
  readonly tool: Readonly<ToolDefinition>;
  /** Supplied by the caller (config arrives in a later stage); clamped to 0..3. */
  readonly approvalMaxRisk: number;
}

export function clampApprovalMaxRisk(n: number): ApprovalMaxRisk {
  if (!Number.isInteger(n)) throw new TypeError(`approvalMaxRisk must be an integer, got ${n}`);
  return Math.min(Math.max(n, 0), APPROVAL_ABSOLUTE_MAX_RISK) as ApprovalMaxRisk;
}

/** Tool identity as bound in projections and envelopes. */
export function toolIdentity(tool: Readonly<ToolDefinition>): PolicyProjection["tool"] {
  return {
    name: tool.name,
    source: tool.source,
    serverId: tool.mcpServerId ?? null,
    serverToolName: tool.mcpToolName ?? null,
  };
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

export function policyProjection(input: PolicyProjectionInput): PolicyProjection {
  const { policy, tool } = input;
  return deepFreeze({
    policyVersion: policy.policyVersion,
    tool: toolIdentity(tool),
    toolRule: {
      denylisted: policy.denylist.includes(tool.name),
      allowlistMode: policy.allowlist === null ? "unrestricted" : "restricted",
      allowlisted: policy.allowlist === null ? null : policy.allowlist.includes(tool.name),
    },
    classification: {
      riskLevel: tool.riskLevel,
      // Same default as the orchestrator (orchestrator.ts:310); unchanged.
      classified: tool.riskClassified ?? tool.source === "native",
      idempotent: tool.idempotent === true,
    },
    autonomy: { level: policy.autonomyLevel },
    approval: { maxRisk: clampApprovalMaxRisk(input.approvalMaxRisk) },
    globalRestrictions: {
      approvalAbsoluteMaxRisk: APPROVAL_ABSOLUTE_MAX_RISK,
      riskFourApprovable: false,
      unknownToolsDenied: true,
      unclassifiedToolsDenied: true,
    },
  } as const);
}

/** SHA-256("vanta-policy-v1\n" || JCS(projection)). */
export function policyFingerprint(projection: PolicyProjection): PolicyFingerprint {
  return domainHash(DOMAIN.policy, projection) as PolicyFingerprint;
}

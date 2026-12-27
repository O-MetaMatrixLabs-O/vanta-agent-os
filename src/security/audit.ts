/**
 * Authorization provenance / audit record builder (ADR-017 §8, Stage 5, S5-D2).
 *
 * Pure, decision-free module in src/security/: computes domain-separated
 * argHash ("vanta-args-v1\n" || JCS(args)) and assembles a deep-frozen
 * AuthorizationAuditRecord answering "why was this exact attempt allowed
 * (or refused)?" from events.jsonl alone (joining approvalId → approval_granted
 * for approver/grant time without duplicating approval state).
 *
 * NEVER imports PermissionEngine values, NEVER calls evaluate/invoke/execute,
 * NEVER constructs a PermissionDecision, and NEVER copies raw arguments.
 */

import { createHash } from "node:crypto";
import type { AutonomyLevel, RiskLevel } from "../core/types.js";
import type { ToolDefinition } from "../tools/registry.js";
import {
  ApprovalBindingError,
  provenanceFor,
  schemaHash,
  type ProvenanceMap,
} from "./approval-types.js";
import { CanonicalizationError, canonicalize } from "./canonicalization.js";
import { policyFingerprint, policyProjection, toolIdentity } from "./policy-fingerprint.js";
import type { PolicySnapshot } from "./policy-snapshot.js";

export const ARG_HASH_DOMAIN = "vanta-args-v1" as const;

export interface AuthorizationAuditTool {
  readonly name: string;
  readonly source: "native" | "mcp" | "unknown";
  readonly serverId: string | null;
  readonly serverToolName: string | null;
  readonly schemaHash: string | null;
}

export interface AuthorizationAuditRecord {
  readonly decision: string;
  readonly rule: string;
  readonly reason: string;
  readonly riskLevel: RiskLevel | null;
  readonly autonomyLevel: AutonomyLevel;
  readonly approvalMaxRisk: 0 | 1 | 2 | 3;
  readonly policyFingerprint: string | null;
  readonly tool: AuthorizationAuditTool;
  readonly argHash: string | null;
  readonly provenance: ProvenanceMap;
  readonly approvalId: string | null;
  readonly bindingHash: string | null;
}

export interface BuildAuthorizationAuditInput {
  readonly policy: PolicySnapshot;
  readonly toolName: string;
  readonly tool?: Readonly<ToolDefinition>;
  readonly resolvedArgs: unknown;
  readonly rawArgs: Readonly<Record<string, unknown>>;
  readonly stepKinds: (stepId: string) => "model" | "tool";
  readonly simulated: (stepId: string) => boolean;
  readonly decision: string;
  readonly rule: string;
  readonly reason: string;
  readonly approvalId?: string | null;
  readonly bindingHash?: string | null;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

/**
 * SHA-256("vanta-args-v1\n" || JCS(args)).
 * Fail-closed: returns null if args are undefined or outside the canonical profile.
 */
export function argHash(args: unknown): string | null {
  if (args === undefined) return null;
  try {
    const body = canonicalize(args);
    return createHash("sha256").update(`${ARG_HASH_DOMAIN}\n`, "utf8").update(body, "utf8").digest("hex");
  } catch (err) {
    if (err instanceof CanonicalizationError) return null;
    throw err;
  }
}

/** Build a deep-frozen ADR-017 §8 authorization audit record. Never decides, never throws on unrepresentable inputs. */
export function buildAuthorizationAudit(input: BuildAuthorizationAuditInput): AuthorizationAuditRecord {
  const { policy, toolName, tool, resolvedArgs, rawArgs, stepKinds, simulated, decision, rule, reason } = input;
  const provenance = provenanceFor({ rawArgs, stepKinds, simulated });

  let pf: string | null = null;
  let sh: string | null = null;
  let auditTool: AuthorizationAuditTool;
  let riskLevel: RiskLevel | null = null;

  if (tool) {
    const id = toolIdentity(tool);
    riskLevel = tool.riskLevel;
    try {
      pf = policyFingerprint(policyProjection({ policy, tool, approvalMaxRisk: policy.approvalMaxRisk }));
    } catch (err) {
      if (!(err instanceof CanonicalizationError || err instanceof ApprovalBindingError)) throw err;
    }
    try {
      sh = schemaHash(tool.parameters);
    } catch (err) {
      if (!(err instanceof CanonicalizationError || err instanceof ApprovalBindingError)) throw err;
    }
    auditTool = {
      name: id.name,
      source: id.source,
      serverId: id.serverId,
      serverToolName: id.serverToolName,
      schemaHash: sh,
    };
  } else {
    auditTool = {
      name: toolName,
      source: "unknown",
      serverId: null,
      serverToolName: null,
      schemaHash: null,
    };
  }

  const isScoped = decision === "allow_with_approval";
  return deepFreeze({
    decision,
    rule,
    reason,
    riskLevel,
    autonomyLevel: policy.autonomyLevel,
    approvalMaxRisk: policy.approvalMaxRisk,
    policyFingerprint: pf,
    tool: auditTool,
    argHash: argHash(resolvedArgs),
    provenance,
    approvalId: isScoped ? (input.approvalId ?? null) : null,
    bindingHash: isScoped ? (input.bindingHash ?? null) : null,
  });
}

/**
 * Scoped-approval context builder (ADR-017 Stage 2, Option D).
 *
 * Pure, decision-free module in src/security/: recomputes policy fingerprint,
 * provenance, schema hash, canonical argument clone, approval envelope, and
 * binding hash from CURRENT state, producing an immutable AuthorizationRequest.
 *
 * This module NEVER decides authorization, NEVER imports Permission Engine
 * values, NEVER returns a PermissionDecision, and NEVER executes tools. The
 * Permission Engine remains the sole authorization authority.
 */

import type { JsonValue, RiskLevel } from "../core/types.js";
import type { ApprovalCandidate, ApprovalContext, ApprovalEvidence } from "../tools/permissions.js";
import type { ToolDefinition } from "../tools/registry.js";
import {
  ApprovalBindingError,
  approvalEnvelope,
  bindingHash,
  provenanceFor,
  schemaHash,
  type ApprovalEnvelope,
  type PolicyFingerprint,
  type ProvenanceMap,
  type RequestNonce,
  type SchemaHash,
} from "./approval-types.js";
import { CanonicalizationError, canonicalize, parseStrictJson, type CanonicalValue } from "./canonicalization.js";
import { policyFingerprint, policyProjection } from "./policy-fingerprint.js";
import type { PolicySnapshot } from "./policy-snapshot.js";

/** Deep-frozen snapshot of a ToolDefinition taken at authorization-request construction (D-7). */
export interface FrozenToolView {
  readonly name: string;
  readonly description: string;
  readonly source: "native" | "mcp";
  readonly mcpServerId?: string;
  readonly mcpToolName?: string;
  readonly riskLevel: RiskLevel;
  readonly riskClassified?: boolean;
  readonly idempotent?: boolean;
  readonly parameters: JsonValue;
}

/**
 * Immutable authorization request (Stage 2, D-5).
 * Holds the exact frozen tool view and frozen canonical argument clone that
 * were hashed, so Stage 4 can validate and dispatch the exact bytes checked.
 */
export interface AuthorizationRequest {
  readonly taskId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly tool: FrozenToolView;
  /** Deep-frozen canonical clone of resolvedArgs; null when unrepresentable (not approvable). */
  readonly args: Readonly<Record<string, CanonicalValue>> | null;
  readonly policy: PolicySnapshot;
  readonly policyFingerprint: PolicyFingerprint;
  readonly schemaHash: SchemaHash | null;
  readonly provenance: ProvenanceMap;
  readonly envelope: ApprovalEnvelope | null;
  readonly evidence: ApprovalEvidence;
  readonly unrepresentableReason: string | null;
}

export interface BuildAuthorizationRequestInput {
  readonly taskId: string;
  readonly stepId: string;
  readonly attempt: number;
  /** Must be the same frozen PolicySnapshot the Permission Engine was built from. */
  readonly policy: PolicySnapshot;
  readonly tool: Readonly<ToolDefinition>;
  /** Resolved final arguments (after $fromStep substitution). */
  readonly resolvedArgs: unknown;
  /** Raw step definition arguments (before $fromStep resolution) for provenance. */
  readonly rawArgs: Readonly<Record<string, unknown>>;
  readonly stepKinds: (stepId: string) => "model" | "tool";
  readonly simulated: (stepId: string) => boolean;
  readonly requestNonce: RequestNonce;
  readonly now: number;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

function freezeToolView(tool: Readonly<ToolDefinition>, clonedParameters: JsonValue): FrozenToolView {
  return deepFreeze({
    name: tool.name,
    description: tool.description,
    source: tool.source,
    ...(tool.mcpServerId !== undefined ? { mcpServerId: tool.mcpServerId } : {}),
    ...(tool.mcpToolName !== undefined ? { mcpToolName: tool.mcpToolName } : {}),
    riskLevel: tool.riskLevel,
    ...(tool.riskClassified !== undefined ? { riskClassified: tool.riskClassified } : {}),
    ...(tool.idempotent !== undefined ? { idempotent: tool.idempotent } : {}),
    parameters: clonedParameters,
  });
}

/**
 * Recompute all binding evidence from current state.
 * Fail-closed on unrepresentable args/schema (Q6): returns recomputedBindingHash: null
 * instead of falling back to lossy serialization.
 */
export function buildAuthorizationRequest(input: BuildAuthorizationRequestInput): AuthorizationRequest {
  const { taskId, stepId, attempt, policy, tool, resolvedArgs, rawArgs, stepKinds, simulated, requestNonce, now } = input;

  const provenance = provenanceFor({ rawArgs, stepKinds, simulated });
  const provenanceLabels = Object.freeze([...new Set(Object.values(provenance).flat())].sort());
  const pf = policyFingerprint(policyProjection({ policy, tool, approvalMaxRisk: policy.approvalMaxRisk }));

  let clonedParams: JsonValue | null = null;
  let sh: SchemaHash | null = null;
  let unrepresentableReason: string | null = null;

  try {
    clonedParams = parseStrictJson(canonicalize(tool.parameters)) as JsonValue;
    sh = schemaHash(clonedParams);
  } catch (err) {
    if (err instanceof CanonicalizationError || err instanceof ApprovalBindingError) {
      unrepresentableReason = `unrepresentable tool schema: ${err.message}`;
    } else {
      throw err;
    }
  }

  const frozenTool = freezeToolView(tool, clonedParams ?? null);

  let envelope: ApprovalEnvelope | null = null;
  let args: Readonly<Record<string, CanonicalValue>> | null = null;
  let recomputedBindingHash: string | null = null;

  if (unrepresentableReason === null) {
    try {
      envelope = approvalEnvelope({
        taskId,
        stepId,
        attempt,
        tool: frozenTool,
        args: resolvedArgs as Readonly<Record<string, unknown>>,
        provenance,
        policyFingerprint: pf,
        requestNonce,
      });
      args = envelope.args;
      recomputedBindingHash = bindingHash(envelope);
    } catch (err) {
      if (err instanceof CanonicalizationError || err instanceof ApprovalBindingError) {
        unrepresentableReason = err.message;
      } else {
        throw err;
      }
    }
  }

  const evidence: ApprovalEvidence = Object.freeze({
    taskId,
    stepId,
    attempt,
    recomputedBindingHash,
    provenanceLabels,
    now,
  });

  return Object.freeze({
    taskId,
    stepId,
    attempt,
    tool: frozenTool,
    args,
    policy,
    policyFingerprint: pf,
    schemaHash: sh,
    provenance,
    envelope,
    evidence,
    unrepresentableReason,
  });
}

/** Package recomputed evidence and an optional stored candidate as PE data. Never decides. */
export function toApprovalContext(authReq: AuthorizationRequest, candidate?: ApprovalCandidate): ApprovalContext {
  return Object.freeze({
    ...(candidate !== undefined ? { candidate } : {}),
    evidence: authReq.evidence,
  });
}

/**
 * Scoped Approvals: data model + binding (Stage 1, ADR-017 rev 3 §§3, 5.5, 7, 9).
 *
 * Stage 1 defines the approval event/types semantics necessary for the model, but
 * does not implement durable approval event persistence. Durable event recording
 * belongs to the later stage that introduces approval persistence/consumption.
 *
 * NOTHING HERE GRANTS AUTHORITY. An approval (record, envelope, or hash) does NOT
 * grant authority by itself; a matching approval is necessary but never sufficient
 * for execution. Only the Permission Engine authorizes, and hard denials always win.
 * These functions never execute tools, evaluate or bypass policy, elevate autonomy,
 * override denials, resume, consume, or dispatch. They are pure (the nonce RNG is the
 * only source of nondeterminism) and return deep-frozen data.
 *
 * ADR-014 A4 (verbatim): "Once a durable dispatch boundary has been crossed and the
 * external outcome cannot be established, the task enters BLOCKED regardless of tool
 * idempotency. Idempotency does not authorize replay or recovery."
 */

import { randomBytes } from "node:crypto";
import type { JsonValue, RiskLevel } from "../core/types.js";
import type { ToolDefinition } from "../tools/registry.js";
import { CANONICAL_LIMITS, canonicalize, parseStrictJson, type CanonicalLimits, type CanonicalValue } from "./canonicalization.js";
import { DOMAIN, domainHash, isSha256Hex, type BindingHash, type PolicyFingerprint, type SchemaHash } from "./hashing.js";
import { toolIdentity } from "./policy-fingerprint.js";

export type { BindingHash, PolicyFingerprint, SchemaHash, Sha256Hex } from "./hashing.js";

declare const nonceBrand: unique symbol;
export type RequestNonce = string & { readonly [nonceBrand]: "RequestNonce" };

export const APPROVAL_PROTOCOL = "vanta-approval" as const;
export const APPROVAL_PROTOCOL_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Provenance (general, not AI-specific; representation + binding only)
// ---------------------------------------------------------------------------

export type OriginLabel =
  | "human_input"
  | "task_definition"
  | "external_untrusted"
  | `model_output:${string}`
  | `tool_output:${string}`
  | `simulated:${string}`;

const LABEL = /^(human_input|task_definition|external_untrusted|(model_output|tool_output|simulated):[A-Za-z0-9._-]{1,64})$/;

export function isOriginLabel(v: unknown): v is OriginLabel {
  return typeof v === "string" && LABEL.test(v);
}

export type ProvenanceMap = Readonly<Record<string, readonly OriginLabel[]>>;

/** Canonical label set: validated, de-duplicated, sorted (UTF-16 code units). */
export function normalizeLabels(labels: readonly string[]): readonly OriginLabel[] {
  for (const l of labels) if (!isOriginLabel(l)) throw new ApprovalBindingError(`invalid origin label: ${JSON.stringify(l)}`);
  return Object.freeze([...new Set(labels as OriginLabel[])].sort());
}

function isStepRef(v: unknown): v is { $fromStep: string } {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).length === 1 &&
    typeof (v as Record<string, unknown>).$fromStep === "string"
  );
}

/**
 * Per top-level argument: a literal → task_definition; {"$fromStep": s} →
 * model_output:s or tool_output:s by the source step's kind, plus simulated:s if that
 * step was simulated (ADR-015 P6). Representation only; enforcement is a later stage.
 */
export function provenanceFor(input: {
  readonly rawArgs: Readonly<Record<string, unknown>>;
  readonly stepKinds: (stepId: string) => "model" | "tool";
  readonly simulated: (stepId: string) => boolean;
}): ProvenanceMap {
  const out: Record<string, readonly OriginLabel[]> = {};
  for (const [k, v] of Object.entries(input.rawArgs)) {
    if (isStepRef(v)) {
      const s = v.$fromStep;
      const labels: string[] = [input.stepKinds(s) === "model" ? `model_output:${s}` : `tool_output:${s}`];
      if (input.simulated(s)) labels.push(`simulated:${s}`);
      out[k] = normalizeLabels(labels);
    } else out[k] = normalizeLabels(["task_definition"]);
  }
  return Object.freeze(out);
}

/** True if any argument derives from simulated (dry-run) output. Such actions are not approvable (ADR-017 decision 5). */
export function hasSimulatedOrigin(provenance: ProvenanceMap): boolean {
  return Object.values(provenance).some((ls) => ls.some((l) => l.startsWith("simulated:")));
}

// ---------------------------------------------------------------------------
// Envelope (ADR-017 §5.5): every field required; no wildcard, pattern, or optional "any".
// ---------------------------------------------------------------------------

export interface ApprovalToolIdentity {
  readonly name: string;
  readonly source: "native" | "mcp";
  readonly serverId: string | null;
  readonly serverToolName: string | null;
  readonly schemaHash: SchemaHash;
}

export interface ApprovalEnvelope {
  readonly protocol: typeof APPROVAL_PROTOCOL;
  readonly version: typeof APPROVAL_PROTOCOL_VERSION;
  readonly task: { readonly taskId: string };
  /** One attempt only: never a range, never a retry budget. */
  readonly step: { readonly stepId: string; readonly attempt: number };
  readonly tool: ApprovalToolIdentity;
  /** Concrete, already-resolved final arguments (vanta-jcs-v1). */
  readonly args: { readonly [name: string]: CanonicalValue };
  /** Classification at request time (not permission). */
  readonly riskLevel: RiskLevel;
  readonly idempotent: boolean;
  readonly policyFingerprint: PolicyFingerprint;
  readonly provenance: ProvenanceMap;
  readonly requestNonce: RequestNonce;
}

export class ApprovalBindingError extends Error {
  constructor(message: string) {
    super(`approval binding: ${message}`);
    this.name = "ApprovalBindingError";
  }
}

/** Envelope canonical limits: argument limits plus a fixed allowance for the envelope itself. */
export const ENVELOPE_LIMITS: CanonicalLimits = Object.freeze({
  maxDepth: CANONICAL_LIMITS.maxDepth + 2,
  maxMembers: CANONICAL_LIMITS.maxMembers * 2 + 64,
  maxBytes: CANONICAL_LIMITS.maxBytes + 16_384,
});

/** SHA-256("vanta-schema-v1\n" || JCS(parameters)) over the schema as registered. Fails closed. */
export function schemaHash(parameters: JsonValue): SchemaHash {
  return domainHash(DOMAIN.schema, parameters) as SchemaHash;
}

const NONCE = /^[0-9a-f]{16}$/;

export function newRequestNonce(rand: (n: number) => Uint8Array = (n) => randomBytes(n)): RequestNonce {
  const bytes = rand(8);
  if (bytes.length !== 8) throw new ApprovalBindingError("nonce RNG must return 8 bytes");
  return Buffer.from(bytes).toString("hex") as RequestNonce;
}

function containsStepRef(v: unknown): boolean {
  if (isStepRef(v)) return true;
  if (Array.isArray(v)) return v.some(containsStepRef);
  if (v && typeof v === "object") return Object.values(v).some(containsStepRef);
  return false;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

const ENVELOPE_INPUT_KEYS = ["args", "attempt", "policyFingerprint", "provenance", "requestNonce", "stepId", "taskId", "tool"];

export interface ApprovalEnvelopeInput {
  readonly taskId: string;
  readonly stepId: string;
  readonly attempt: number;
  /** From the sealed registry: identity, schema, risk, and idempotency all come from here. */
  readonly tool: Readonly<ToolDefinition>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly provenance: Readonly<Record<string, readonly string[]>>;
  readonly policyFingerprint: PolicyFingerprint;
  readonly requestNonce: RequestNonce;
}

/**
 * Build the immutable envelope. Throws ApprovalBindingError (or CanonicalizationError
 * for unrepresentable args: such an action is simply not approvable) on any violation.
 */
export function approvalEnvelope(input: ApprovalEnvelopeInput): ApprovalEnvelope {
  const extra = Object.keys(input).filter((k) => !ENVELOPE_INPUT_KEYS.includes(k));
  if (extra.length > 0) throw new ApprovalBindingError(`unknown input keys: ${extra.join(", ")}`);
  const { taskId, stepId, attempt, tool } = input;
  const nonEmpty = (v: unknown, what: string) => {
    if (typeof v !== "string" || v.length === 0 || v === "*") throw new ApprovalBindingError(`${what} must be a concrete non-empty string`);
  };
  nonEmpty(taskId, "taskId");
  nonEmpty(stepId, "stepId");
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) throw new ApprovalBindingError("attempt must be an integer >= 1");
  nonEmpty(tool.name, "tool.name");
  const id = toolIdentity(tool);
  if (id.source === "mcp") {
    nonEmpty(id.serverId, "tool.serverId");
    nonEmpty(id.serverToolName, "tool.serverToolName");
  } else if (id.source === "native") {
    if (id.serverId !== null || id.serverToolName !== null) throw new ApprovalBindingError("native tool must not carry MCP identity");
  } else throw new ApprovalBindingError("tool.source must be native or mcp");
  if (!isSha256Hex(input.policyFingerprint)) throw new ApprovalBindingError("policyFingerprint must be 64 lowercase hex");
  if (typeof input.requestNonce !== "string" || !NONCE.test(input.requestNonce)) throw new ApprovalBindingError("requestNonce must be 16 lowercase hex");

  const rawArgs = input.args;
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) throw new ApprovalBindingError("args must be an object");
  if (containsStepRef(rawArgs)) throw new ApprovalBindingError("args must be fully resolved (no $fromStep reference)");
  // Validate + clone through the canonical form (fails closed on anything outside the profile).
  const args = parseStrictJson(canonicalize(rawArgs)) as { [name: string]: CanonicalValue };

  const argKeys = Object.keys(args).sort();
  const provKeys = Object.keys(input.provenance).sort();
  if (argKeys.join("\u0000") !== provKeys.join("\u0000")) throw new ApprovalBindingError("provenance keys must equal argument keys exactly");
  const provenance: Record<string, readonly OriginLabel[]> = {};
  for (const k of provKeys) {
    const labels = input.provenance[k]!;
    if (labels.length === 0) throw new ApprovalBindingError(`provenance for "${k}" must not be empty`);
    provenance[k] = normalizeLabels(labels);
  }

  return deepFreeze({
    protocol: APPROVAL_PROTOCOL,
    version: APPROVAL_PROTOCOL_VERSION,
    task: { taskId },
    step: { stepId, attempt },
    tool: { ...id, schemaHash: schemaHash(tool.parameters) },
    args: { ...args },
    riskLevel: tool.riskLevel,
    idempotent: tool.idempotent === true,
    policyFingerprint: input.policyFingerprint,
    provenance,
    requestNonce: input.requestNonce,
  });
}

/** SHA-256("vanta-approval-v1\n" || JCS(envelope)). */
export function bindingHash(envelope: ApprovalEnvelope): BindingHash {
  return domainHash(DOMAIN.approval, envelope, ENVELOPE_LIMITS) as BindingHash;
}

// ---------------------------------------------------------------------------
// Lifecycle (ADR-017 §9). Pure table; no persistence, no clock, no side effects.
// ---------------------------------------------------------------------------

export type ApprovalState = "PENDING" | "GRANTED" | "CONSUMED" | "REJECTED" | "REVOKED" | "EXPIRED" | "INVALIDATED";

export const APPROVAL_STATES: readonly ApprovalState[] = Object.freeze([
  "PENDING", "GRANTED", "CONSUMED", "REJECTED", "REVOKED", "EXPIRED", "INVALIDATED",
]);

export const TERMINAL_APPROVAL_STATES: readonly ApprovalState[] = Object.freeze(["CONSUMED", "REJECTED", "REVOKED", "EXPIRED", "INVALIDATED"]);

const LEGAL: Readonly<Record<ApprovalState | "NONE", readonly ApprovalState[]>> = Object.freeze({
  NONE: Object.freeze(["PENDING"] as ApprovalState[]),
  PENDING: Object.freeze(["GRANTED", "REJECTED", "REVOKED", "EXPIRED", "INVALIDATED"] as ApprovalState[]),
  GRANTED: Object.freeze(["CONSUMED", "REVOKED", "EXPIRED", "INVALIDATED"] as ApprovalState[]),
  CONSUMED: Object.freeze([] as ApprovalState[]),
  REJECTED: Object.freeze([] as ApprovalState[]),
  REVOKED: Object.freeze([] as ApprovalState[]),
  EXPIRED: Object.freeze([] as ApprovalState[]),
  INVALIDATED: Object.freeze([] as ApprovalState[]),
});

export class IllegalApprovalTransition extends Error {
  constructor(readonly from: ApprovalState | null, readonly to: ApprovalState) {
    super(`illegal approval transition ${from ?? "(none)"} → ${to}`);
    this.name = "IllegalApprovalTransition";
  }
}

export function isLegalApprovalTransition(from: ApprovalState | null, to: ApprovalState): boolean {
  return (LEGAL[from ?? "NONE"] ?? []).includes(to);
}

/** Throws IllegalApprovalTransition unless legal. Terminal states never return to GRANTED. */
export function approvalTransition(from: ApprovalState | null, to: ApprovalState): void {
  if (!isLegalApprovalTransition(from, to)) throw new IllegalApprovalTransition(from, to);
}

/** Record shape (Stage 1: type only; storage belongs to a later stage). Holding one grants nothing. */
export interface ApprovalRecord {
  readonly approvalId: string;
  readonly state: ApprovalState;
  readonly envelope: ApprovalEnvelope;
  readonly bindingHash: BindingHash;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly approver?: { readonly kind: "local_cli"; readonly user: string; readonly host: string; readonly pid: number };
  readonly reason?: string;
}

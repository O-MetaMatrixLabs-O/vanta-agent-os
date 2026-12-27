/**
 * Phase 2 Task Engine: definitions, records, state machine, events, reducer (ADR-014).
 *
 * Pure module: no I/O, no tool or model access.
 */

import type { AutonomyLevel, JsonValue, RiskLevel } from "../core/types.js";
import { TaskStatus } from "../core/task.js";
import type { LoopLimits, LoopStopReason, LoopUsage } from "./loop-types.js";
import {
  approvalTransition,
  type ApprovalEnvelope,
  type ApprovalRecord,
  type BindingHash,
  type ProvenanceMap,
} from "../security/approval-types.js";

export { TaskStatus };

/** Statuses used by static Phase 2 tasks (mode="steps"). */
export type StaticTaskStatus =
  | TaskStatus.CREATED
  | TaskStatus.EXECUTING
  | TaskStatus.PAUSED
  | TaskStatus.AWAITING_APPROVAL
  | TaskStatus.BLOCKED
  | TaskStatus.COMPLETED
  | TaskStatus.FAILED
  | TaskStatus.CANCELLED;

/** Active task statuses across Phase 2 & Phase 4 (activates reserved PLANNING & EVALUATING per ADR-018 P4-D2). */
export type Phase4TaskStatus = StaticTaskStatus | TaskStatus.PLANNING | TaskStatus.EVALUATING;

/** Compatibility alias for TaskRecord.status. Static tasks remain restricted to StaticTaskStatus via TRANSITIONS. */
export type Phase2TaskStatus = Phase4TaskStatus;

/** Allowed transitions for static Phase 2 tasks. BLOCKED has no exits (D5; IDEA-009). Terminal states have none. */
export const TRANSITIONS: Readonly<Record<Phase2TaskStatus, readonly Phase2TaskStatus[]>> = {
  [TaskStatus.CREATED]: [TaskStatus.EXECUTING, TaskStatus.CANCELLED],
  [TaskStatus.EXECUTING]: [
    TaskStatus.COMPLETED,
    TaskStatus.FAILED,
    TaskStatus.AWAITING_APPROVAL,
    TaskStatus.PAUSED,
    TaskStatus.BLOCKED,
    TaskStatus.CANCELLED,
  ],
  [TaskStatus.PAUSED]: [TaskStatus.EXECUTING, TaskStatus.CANCELLED],
  [TaskStatus.AWAITING_APPROVAL]: [TaskStatus.EXECUTING, TaskStatus.CANCELLED],
  [TaskStatus.BLOCKED]: [],
  [TaskStatus.COMPLETED]: [],
  [TaskStatus.FAILED]: [],
  [TaskStatus.CANCELLED]: [],
  [TaskStatus.PLANNING]: [],
  [TaskStatus.EVALUATING]: [],
};

export function canTransition(from: Phase4TaskStatus, to: Phase4TaskStatus): boolean {
  return (TRANSITIONS as Record<string, readonly string[]>)[from]?.includes(to) ?? false;
}

/** Task execution mode: fixed Phase 2 step list ("steps", default) or Phase 4 bounded goal loop ("goal"). */
export type TaskMode = "steps" | "goal";

/** Allowed transitions for Phase 4 goal tasks. Terminal states & BLOCKED remain strictly absorbing. */
export const GOAL_TRANSITIONS: Readonly<Record<Phase4TaskStatus, readonly Phase4TaskStatus[]>> = {
  [TaskStatus.CREATED]: [TaskStatus.PLANNING, TaskStatus.CANCELLED],
  [TaskStatus.PLANNING]: [TaskStatus.EVALUATING, TaskStatus.PAUSED, TaskStatus.FAILED, TaskStatus.CANCELLED],
  [TaskStatus.EVALUATING]: [
    TaskStatus.EXECUTING,
    TaskStatus.PLANNING,
    TaskStatus.COMPLETED,
    TaskStatus.FAILED,
    TaskStatus.PAUSED,
    TaskStatus.CANCELLED,
  ],
  [TaskStatus.EXECUTING]: [
    TaskStatus.PLANNING,
    TaskStatus.AWAITING_APPROVAL,
    TaskStatus.PAUSED,
    TaskStatus.BLOCKED,
    TaskStatus.FAILED,
    TaskStatus.CANCELLED,
  ],
  [TaskStatus.PAUSED]: [TaskStatus.PLANNING, TaskStatus.EXECUTING, TaskStatus.CANCELLED],
  [TaskStatus.AWAITING_APPROVAL]: [TaskStatus.EXECUTING, TaskStatus.CANCELLED],
  [TaskStatus.BLOCKED]: [],
  [TaskStatus.COMPLETED]: [],
  [TaskStatus.FAILED]: [],
  [TaskStatus.CANCELLED]: [],
};

export function canTransitionForMode(mode: TaskMode, from: Phase4TaskStatus, to: Phase4TaskStatus): boolean {
  if (mode === "goal") return GOAL_TRANSITIONS[from]?.includes(to) ?? false;
  return canTransition(from, to);
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`invalid task transition ${from} → ${to}`);
    this.name = "InvalidTransitionError";
  }
}

// ---------------------------------------------------------------- definitions

/** Whole-value reference to an earlier step's output (D3). */
export interface StepOutputRef {
  $fromStep: string;
}

export interface ToolStepSpec {
  kind: "tool";
  id: string;
  tool: string;
  args: Record<string, JsonValue | StepOutputRef>;
}

export interface ModelStepSpec {
  kind: "model";
  id: string;
  prompt: string;
}

export type StepSpec = ToolStepSpec | ModelStepSpec;

export interface TaskDefinition {
  name: string;
  steps: StepSpec[];
}

export const STEP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_PROMPT_CHARS = 8000;
export const OUTPUT_MAX_CHARS = 4000;

export class TaskDefinitionError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid task definition: ${problems.join("; ")}`);
    this.name = "TaskDefinitionError";
  }
}

export function isStepOutputRef(v: unknown): v is StepOutputRef {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).length === 1 &&
    typeof (v as Record<string, unknown>).$fromStep === "string"
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate an untrusted (parsed JSON) task definition. Throws TaskDefinitionError. */
export function parseTaskDefinition(raw: unknown, maxSteps: number): TaskDefinition {
  const problems: string[] = [];
  if (!isPlainObject(raw)) throw new TaskDefinitionError(["definition must be a JSON object"]);
  for (const k of Object.keys(raw)) if (k !== "name" && k !== "steps") problems.push(`unknown key "${k}"`);
  const name = raw.name;
  if (typeof name !== "string" || name.length === 0 || name.length > 200) problems.push("name must be a 1–200 char string");
  const steps = raw.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    problems.push("steps must be a non-empty array");
    throw new TaskDefinitionError(problems);
  }
  if (steps.length > maxSteps) problems.push(`too many steps (${steps.length} > ${maxSteps})`);
  const seen = new Set<string>();
  const out: StepSpec[] = [];
  steps.forEach((s, i) => {
    const at = `steps[${i}]`;
    if (!isPlainObject(s)) {
      problems.push(`${at} must be an object`);
      return;
    }
    const id = s.id;
    if (typeof id !== "string" || !STEP_ID_PATTERN.test(id)) problems.push(`${at}.id must match ${STEP_ID_PATTERN}`);
    else if (seen.has(id)) problems.push(`${at}.id "${id}" is duplicated`);
    if (s.kind === "tool") {
      for (const k of Object.keys(s)) if (!["kind", "id", "tool", "args"].includes(k)) problems.push(`${at}: unknown key "${k}"`);
      if (typeof s.tool !== "string" || s.tool.length === 0) problems.push(`${at}.tool must be a string`);
      const args = s.args ?? {};
      if (!isPlainObject(args)) problems.push(`${at}.args must be an object`);
      else {
        for (const [k, v] of Object.entries(args)) {
          if (isPlainObject(v) && "$fromStep" in v) {
            if (!isStepOutputRef(v)) problems.push(`${at}.args.${k}: malformed $fromStep reference`);
            else if (!seen.has(v.$fromStep)) problems.push(`${at}.args.${k}: $fromStep "${v.$fromStep}" must name an earlier step`);
          }
        }
      }
      if (typeof id === "string") out.push({ kind: "tool", id, tool: String(s.tool), args: (isPlainObject(args) ? args : {}) as ToolStepSpec["args"] });
    } else if (s.kind === "model") {
      for (const k of Object.keys(s)) if (!["kind", "id", "prompt"].includes(k)) problems.push(`${at}: unknown key "${k}"`);
      if (typeof s.prompt !== "string" || s.prompt.length === 0 || s.prompt.length > MAX_PROMPT_CHARS)
        problems.push(`${at}.prompt must be a 1–${MAX_PROMPT_CHARS} char string`);
      if (typeof id === "string") out.push({ kind: "model", id, prompt: String(s.prompt) });
    } else {
      problems.push(`${at}.kind must be "tool" or "model"`);
    }
    if (typeof id === "string") seen.add(id);
  });
  if (problems.length) throw new TaskDefinitionError(problems);
  // Deep copy + freeze: the step list is immutable after creation (D3).
  return deepFreeze(JSON.parse(JSON.stringify({ name, steps: out })) as TaskDefinition);
}

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

// ---------------------------------------------------------------- records

export type StepStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "AWAITING_APPROVAL" | "OUTCOME_UNKNOWN" | "CANCELLED";

export interface StepRecord {
  id: string;
  kind: StepSpec["kind"];
  status: StepStatus;
  /** Counted attempts (authorized/executed). approval_required checks are not counted. */
  attempts: number;
  output?: string;
  error?: string;
  /** D5: set when an interrupted non-idempotent step's outcome cannot be established. */
  outcomeUnknown?: boolean;
  lastResultStatus?: string;
  /** P6: SUCCEEDED by simulation only (dry-run); no external call was made. */
  simulated?: boolean;
  /** P6: consumed a `$fromStep` output that was simulated. */
  usedSimulatedInput?: boolean;
  /** Stage 5 (ADR-017 §8): most recent authorization audit record for this tool step. */
  lastAuthorization?: AuthorizationAuditRecord;
}

/** ADR-017 §8 tool identity snapshot inside an authorization audit record. */
export interface AuthorizationAuditTool {
  readonly name: string;
  readonly source: "native" | "mcp" | "unknown";
  readonly serverId: string | null;
  readonly serverToolName: string | null;
  readonly schemaHash: string | null;
}

/** ADR-017 §8 structured authorization audit record ("why was this exact attempt allowed/refused?"). */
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

export interface TaskLimitsSnapshot {
  maxAttemptsPerStep: number;
  maxAttemptsTotal: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxSteps: number;
}

export interface TaskRecord {
  id: string;
  name: string;
  definition: TaskDefinition;
  status: Phase4TaskStatus;
  statusReason?: string;
  createdAt: number;
  updatedAt: number;
  limits: TaskLimitsSnapshot;
  usage: { attemptsTotal: number; toolCalls: number; activeMs: number };
  /** P6: true if any step's success was simulated (dry-run). */
  simulated?: boolean;
  steps: StepRecord[];
  /** Index of the step with an open intent (started, no result), if any. */
  /**
   * Step with an open intent (started, no result). `dispatched` becomes true
   * once the external call may have been sent. A missing field (older logs) is
   * treated as dispatched (conservative).
   */
  openIntent?: { stepId: string; attempt: number; idempotent: boolean; dispatched?: boolean };
  /** Scoped approval records for this task (Stage 3, ADR-017). Omitted when empty. */
  approvals?: Record<string, TaskApprovalEntry>;
  /** Phase 4 (ADR-018): execution mode. Omitted in pre-Phase-4 logs (treated as "steps"). */
  mode?: TaskMode;
  /** Phase 4: immutable user goal for mode="goal" tasks. */
  goal?: string;
  /** Phase 4: immutable clamped loop budgets snapshotted at creation. */
  loopLimits?: LoopLimits;
  /** Phase 4: monotonic loop usage counters. */
  loopUsage?: LoopUsage;
  /** Phase 4: explicit machine-readable stop reason. */
  stopReason?: LoopStopReason;
  /** Phase 4: final answer produced by planner "finish" action. */
  finalAnswer?: string;
  /** Phase 4: dynamically planned tool steps indexed by stepId. */
  plannedSteps?: Record<string, { readonly tool: string; readonly args: Record<string, JsonValue>; readonly plannedBy: string; readonly rationale: string }>;
  /** Phase 4: recent (tool, argHash) action fingerprints for stall detection. */
  recentActionFingerprints?: string[];
}

/** Local CLI approver identity (audit only, not authentication; ADR-017 §14). */
export interface ApprovalApprover {
  readonly kind: "local_cli";
  readonly user: string;
  readonly host: string;
  readonly pid: number;
}

/** Informational schema-validation summary captured at request time (ADR-017 decision 3; grants nothing). */
export interface ApprovalSchemaCheck {
  readonly ok: boolean;
  readonly errors?: readonly string[];
}

export interface TaskApprovalEntry extends ApprovalRecord {
  readonly schemaCheck?: ApprovalSchemaCheck;
}

// ---------------------------------------------------------------- events

export type TaskEvent =
  | { type: "created"; at: number; task: TaskRecord }
  | { type: "status"; at: number; to: Phase4TaskStatus; reason?: string }
  | { type: "step_started"; at: number; stepId: string; attempt: number; idempotent: boolean }
  /** Checkpoint written immediately before the external call is sent. */
  | { type: "step_dispatched"; at: number; stepId: string; attempt: number; approvalId?: string; bindingHash?: BindingHash; authorization?: AuthorizationAuditRecord }
  /** A stale lock from a dead / PID-reused owner was reclaimed (audit). */
  | { type: "lock_reclaimed"; at: number; previousOwner: JsonValue }
  /** A cross-process pause request was applied at a step boundary (audit). */
  | { type: "pause_request_consumed"; at: number; requestedAt?: number }
  /** An unfinished final log line (crash mid-append) was trimmed under the lock (audit). */
  | { type: "log_tail_repaired"; at: number; bytesRemoved: number; fragment: string }
  | {
      type: "step_finished";
      at: number;
      stepId: string;
      status: StepStatus;
      countsAttempt: boolean;
      toolCall: boolean;
      activeMs: number;
      output?: string;
      error?: string;
      outcomeUnknown?: boolean;
      resultStatus?: string;
      /** P6: the step was simulated (dry-run); nothing was executed. */
      simulated?: boolean;
      /** P6: a `$fromStep` input of this step came from a simulated step. */
      usedSimulatedInput?: boolean;
      /** Stage 5 (ADR-017 §8): authorization audit record for undispatched tool attempts. */
      authorization?: AuthorizationAuditRecord;
    }
  | { type: "step_reset"; at: number; stepId: string; reason: string }
  | { type: "active_time"; at: number; ms: number }
  | { type: "resume_rejected"; at: number; stepId: string; decision: string; reason: string }
  | {
      type: "approval_requested";
      at: number;
      approvalId: string;
      stepId: string;
      attempt: number;
      envelope: ApprovalEnvelope;
      bindingHash: BindingHash;
      expiresAt: number;
      schemaCheck?: ApprovalSchemaCheck;
    }
  | { type: "approval_granted"; at: number; approvalId: string; bindingHash: BindingHash; approver: ApprovalApprover }
  | { type: "approval_rejected"; at: number; approvalId: string; approver: ApprovalApprover; reason?: string }
  | {
      type: "approval_revoked";
      at: number;
      approvalId: string;
      actor: ApprovalApprover | { readonly kind: "system" };
      reason: string;
    }
  | { type: "approval_expired"; at: number; approvalId: string }
  | { type: "approval_invalidated"; at: number; approvalId: string; reason: string; oldHash?: string; newHash?: string }
  | { type: "loop_cycle_started"; at: number; cycle: number; planStepId: string }
  | { type: "step_planned"; at: number; cycle: number; stepId: string; tool: string; args: Record<string, JsonValue>; plannedBy: string; rationale: string }
  | { type: "loop_usage"; at: number; modelCallsDelta: number; tokensDelta: number; consecutiveErrors: number; actionFingerprint?: string }
  | { type: "loop_finished"; at: number; stopReason: LoopStopReason; answer?: string };

/** Pure reducer. Enforces the transition table; throws on invalid events. */
export function reduce(state: TaskRecord | undefined, e: TaskEvent): TaskRecord {
  if (e.type === "created") {
    if (state) throw new Error("duplicate created event");
    return structuredClone(e.task);
  }
  if (!state) throw new Error(`event ${e.type} before created`);
  const t = structuredClone(state);
  t.updatedAt = e.at;
  const step = (id: string) => {
    const s = t.steps.find((x) => x.id === id);
    if (!s) throw new Error(`unknown step ${id}`);
    return s;
  };
  switch (e.type) {
    case "status":
      if (!canTransitionForMode(t.mode ?? "steps", t.status, e.to)) throw new InvalidTransitionError(t.status, e.to);
      t.status = e.to;
      t.statusReason = e.reason;
      if (t.approvals) {
        if (e.to === TaskStatus.CANCELLED) {
          for (const rec of Object.values(t.approvals)) {
            if (rec.state === "PENDING" || rec.state === "GRANTED") {
              approvalTransition(rec.state, "REVOKED");
              t.approvals[rec.approvalId] = { ...rec, state: "REVOKED", reason: "task_cancelled" };
            }
          }
        } else if (e.to === TaskStatus.COMPLETED || e.to === TaskStatus.FAILED) {
          for (const rec of Object.values(t.approvals)) {
            if (rec.state === "PENDING" || rec.state === "GRANTED") {
              approvalTransition(rec.state, "INVALIDATED");
              t.approvals[rec.approvalId] = { ...rec, state: "INVALIDATED", reason: "task_finished" };
            }
          }
        }
      }
      break;
    case "step_started": {
      const s = step(e.stepId);
      const allowedPlanning = t.mode === "goal" && t.status === TaskStatus.PLANNING && s.kind === "model";
      if (t.status !== TaskStatus.EXECUTING && !allowedPlanning) throw new Error(`step_started while ${t.status}`);
      s.status = "RUNNING";
      t.openIntent = { stepId: e.stepId, attempt: e.attempt, idempotent: e.idempotent, dispatched: false };
      break;
    }
    case "step_dispatched": {
      if (!t.openIntent || t.openIntent.stepId !== e.stepId) throw new Error("step_dispatched without matching intent");
      if (e.approvalId !== undefined) {
        const rec = t.approvals?.[e.approvalId];
        if (!rec) throw new Error(`unknown approval ${e.approvalId}`);
        approvalTransition(rec.state, "CONSUMED");
        if (rec.envelope.step.stepId !== e.stepId || rec.envelope.step.attempt !== e.attempt) {
          throw new Error(`approval ${e.approvalId} does not match step ${e.stepId} attempt ${e.attempt}`);
        }
        if (e.bindingHash !== rec.bindingHash) {
          throw new Error(`bindingHash mismatch for approval ${e.approvalId}`);
        }
        t.approvals![e.approvalId] = { ...rec, state: "CONSUMED" };
      }
      if (e.authorization !== undefined) step(e.stepId).lastAuthorization = e.authorization;
      t.openIntent.dispatched = true;
      break;
    }
    case "lock_reclaimed":
    case "pause_request_consumed":
    case "log_tail_repaired":
      break;
    case "step_finished": {
      const s = step(e.stepId);
      s.status = e.status;
      if (e.countsAttempt) {
        s.attempts += 1;
        t.usage.attemptsTotal += 1;
      }
      if (e.toolCall) t.usage.toolCalls += 1;
      t.usage.activeMs += e.activeMs;
      if (e.output !== undefined) s.output = e.output;
      s.error = e.error;
      if (e.outcomeUnknown) s.outcomeUnknown = true;
      s.lastResultStatus = e.resultStatus;
      if (e.simulated) {
        s.simulated = true;
        t.simulated = true;
      }
      if (e.usedSimulatedInput) s.usedSimulatedInput = true;
      if (e.authorization !== undefined) s.lastAuthorization = e.authorization;
      t.openIntent = undefined;
      break;
    }
    case "step_reset": {
      const s = step(e.stepId);
      if (s.outcomeUnknown) throw new Error("cannot reset a step with an unknown outcome");
      s.status = "PENDING";
      break;
    }
    case "active_time":
      t.usage.activeMs += e.ms;
      break;
    case "resume_rejected":
      break;
    case "approval_requested": {
      step(e.stepId);
      approvalTransition(null, "PENDING");
      t.approvals ??= {};
      if (t.approvals[e.approvalId]) throw new Error(`duplicate approval id ${e.approvalId}`);
      for (const existing of Object.values(t.approvals)) {
        if (existing.envelope.step.stepId === e.stepId && (existing.state === "PENDING" || existing.state === "GRANTED")) {
          throw new Error(`step "${e.stepId}" already has a live approval (${existing.approvalId})`);
        }
      }
      t.approvals[e.approvalId] = {
        approvalId: e.approvalId,
        state: "PENDING",
        envelope: e.envelope,
        bindingHash: e.bindingHash,
        requestedAt: e.at,
        expiresAt: e.expiresAt,
        ...(e.schemaCheck ? { schemaCheck: e.schemaCheck } : {}),
      };
      break;
    }
    case "approval_granted": {
      if (t.status !== TaskStatus.AWAITING_APPROVAL) {
        throw new Error(`approval_granted requires AWAITING_APPROVAL, got ${t.status}`);
      }
      const rec = t.approvals?.[e.approvalId];
      if (!rec) throw new Error(`unknown approval ${e.approvalId}`);
      approvalTransition(rec.state, "GRANTED");
      if (rec.bindingHash !== e.bindingHash) throw new Error(`bindingHash mismatch for approval ${e.approvalId}`);
      t.approvals![e.approvalId] = { ...rec, state: "GRANTED", approver: e.approver };
      break;
    }
    case "approval_rejected": {
      const rec = t.approvals?.[e.approvalId];
      if (!rec) throw new Error(`unknown approval ${e.approvalId}`);
      approvalTransition(rec.state, "REJECTED");
      t.approvals![e.approvalId] = { ...rec, state: "REJECTED", approver: e.approver, ...(e.reason !== undefined ? { reason: e.reason } : {}) };
      break;
    }
    case "approval_revoked": {
      const rec = t.approvals?.[e.approvalId];
      if (!rec) throw new Error(`unknown approval ${e.approvalId}`);
      approvalTransition(rec.state, "REVOKED");
      t.approvals![e.approvalId] = {
        ...rec,
        state: "REVOKED",
        reason: e.reason,
        ...(e.actor.kind === "local_cli" ? { approver: e.actor } : {}),
      };
      break;
    }
    case "approval_expired": {
      const rec = t.approvals?.[e.approvalId];
      if (!rec) throw new Error(`unknown approval ${e.approvalId}`);
      approvalTransition(rec.state, "EXPIRED");
      t.approvals![e.approvalId] = { ...rec, state: "EXPIRED" };
      break;
    }
    case "approval_invalidated": {
      const rec = t.approvals?.[e.approvalId];
      if (!rec) throw new Error(`unknown approval ${e.approvalId}`);
      approvalTransition(rec.state, "INVALIDATED");
      t.approvals![e.approvalId] = { ...rec, state: "INVALIDATED", reason: e.reason };
      break;
    }
    case "loop_cycle_started": {
      if (t.mode !== "goal") throw new Error("loop_cycle_started requires mode=goal");
      if (t.status !== TaskStatus.PLANNING) throw new Error(`loop_cycle_started while ${t.status}`);
      t.loopUsage ??= { cycles: 0, modelCalls: 0, tokensUsed: 0, consecutiveErrors: 0 };
      if (!Number.isInteger(e.cycle) || e.cycle !== t.loopUsage.cycles + 1) {
        throw new Error(`non-monotonic loop cycle ${e.cycle} (expected ${t.loopUsage.cycles + 1})`);
      }
      if (t.steps.some((x) => x.id === e.planStepId)) throw new Error(`duplicate step id ${e.planStepId}`);
      t.loopUsage.cycles = e.cycle;
      t.steps.push({ id: e.planStepId, kind: "model", status: "PENDING", attempts: 0 });
      break;
    }
    case "step_planned": {
      if (t.mode !== "goal") throw new Error("step_planned requires mode=goal");
      if (t.steps.some((x) => x.id === e.stepId)) throw new Error(`duplicate step id ${e.stepId}`);
      t.steps.push({ id: e.stepId, kind: "tool", status: "PENDING", attempts: 0 });
      t.plannedSteps ??= {};
      t.plannedSteps[e.stepId] = {
        tool: e.tool,
        args: structuredClone(e.args),
        plannedBy: e.plannedBy,
        rationale: e.rationale,
      };
      break;
    }
    case "loop_usage": {
      if (t.mode !== "goal") throw new Error("loop_usage requires mode=goal");
      if (!Number.isInteger(e.modelCallsDelta) || e.modelCallsDelta < 0) {
        throw new Error(`modelCallsDelta must be a non-negative integer, got ${e.modelCallsDelta}`);
      }
      if (!Number.isInteger(e.tokensDelta) || e.tokensDelta < 0) {
        throw new Error(`tokensDelta must be a non-negative integer, got ${e.tokensDelta}`);
      }
      if (!Number.isInteger(e.consecutiveErrors) || e.consecutiveErrors < 0) {
        throw new Error(`consecutiveErrors must be a non-negative integer, got ${e.consecutiveErrors}`);
      }
      t.loopUsage ??= { cycles: 0, modelCalls: 0, tokensUsed: 0, consecutiveErrors: 0 };
      t.loopUsage.modelCalls += e.modelCallsDelta;
      t.loopUsage.tokensUsed += e.tokensDelta;
      t.loopUsage.consecutiveErrors = e.consecutiveErrors;
      if (e.actionFingerprint !== undefined) {
        t.recentActionFingerprints ??= [];
        t.recentActionFingerprints.push(e.actionFingerprint);
      }
      break;
    }
    case "loop_finished": {
      if (t.mode !== "goal") throw new Error("loop_finished requires mode=goal");
      t.stopReason = e.stopReason;
      if (e.answer !== undefined) t.finalAnswer = e.answer;
      break;
    }
  }
  return t;
}

export function replay(events: TaskEvent[]): TaskRecord {
  let s: TaskRecord | undefined;
  for (const e of events) s = reduce(s, e);
  if (!s) throw new Error("empty event log");
  return s;
}

export function truncate(text: string, max = OUTPUT_MAX_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

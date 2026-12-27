/**
 * Phase 4 Bounded Autonomous Execution — pure planner schema, budgets,
 * stop reasons, and stall-detection helpers (ADR-018, P4-Stage 1).
 *
 * Pure module: no I/O, no model/MCP access, zero src/security/ imports (P4-D7).
 * Strict JSON parsing (parseStrictJson) is injected as a port by callers so
 * tasks/ never imports src/security/ directly.
 */

import type { JsonValue } from "../core/types.js";

/** Immutable, clamped budgets snapshotted onto a goal task at creation (P4-D5). */
export interface LoopLimits {
  readonly maxCycles: number;
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly maxTokens: number;
  readonly maxConsecutiveErrors: number;
  readonly maxObservationChars: number;
}

/** Monotonic usage counters tracked in events.jsonl for a goal task. */
export interface LoopUsage {
  cycles: number;
  modelCalls: number;
  tokensUsed: number;
  consecutiveErrors: number;
}

/** Explicit, machine-readable stop reason for every terminal or interrupted loop state (ADR-018 §4.2). */
export type LoopStopReason =
  | "completed_by_model"
  | "given_up_by_model"
  | "awaiting_approval"
  | "paused_by_user"
  | "cancelled_by_user"
  | "blocked_outcome_unknown"
  | "budget_cycles_exhausted"
  | "budget_model_calls_exhausted"
  | "budget_tool_calls_exhausted"
  | "budget_tokens_exhausted"
  | "budget_duration_exhausted"
  | "stalled_repeated_action"
  | "consecutive_errors_exhausted"
  | "model_fatal_error";

export interface PlannerToolCallAction {
  readonly action: "tool_call";
  readonly tool: string;
  readonly args: Readonly<Record<string, JsonValue>>;
  readonly rationale: string;
}

export interface PlannerFinishAction {
  readonly action: "finish";
  readonly answer: string;
  readonly rationale: string;
}

export interface PlannerGiveUpAction {
  readonly action: "give_up";
  readonly reason: string;
}

export type PlannerAction = PlannerToolCallAction | PlannerFinishAction | PlannerGiveUpAction;

/** Injected strict JSON parser port (Stage 1 parseStrictJson wired by cli.ts, P4-D7). */
export type StrictJsonParser = (raw: string) => unknown;

export const MAX_PLANNER_TOOL_NAME_CHARS = 128;
export const MAX_PLANNER_RATIONALE_CHARS = 500;
export const MAX_PLANNER_ANSWER_CHARS = 8000;
export const MAX_PLANNER_REASON_CHARS = 500;

export class PlannerParseError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid planner action: ${problems.join("; ")}`);
    this.name = "PlannerParseError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidJsonValue(v: unknown, depth = 0): v is JsonValue {
  if (depth > 32) return false;
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isValidJsonValue(x, depth + 1));
  if (isPlainObject(v)) return Object.values(v).every((x) => isValidJsonValue(x, depth + 1));
  return false;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], problems: string[]): void {
  const allow = new Set(allowed);
  for (const k of Object.keys(obj)) {
    if (!allow.has(k)) problems.push(`unknown key "${k}"`);
  }
}

/**
 * Strictly parse and validate a raw planner model output string into a deep-frozen
 * PlannerAction. Rejects duplicate keys (via injected parseStrictJson), unknown keys
 * (including forged approval or budget fields), and out-of-range strings/values.
 */
export function parsePlannerAction(raw: string, parseJson: StrictJsonParser): PlannerAction {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new PlannerParseError(["planner output must be a non-empty JSON string"]);
  }
  let parsed: unknown;
  try {
    parsed = parseJson(raw);
  } catch (err) {
    throw new PlannerParseError([`JSON parse failed: ${err instanceof Error ? err.message : String(err)}`]);
  }
  if (!isPlainObject(parsed)) {
    throw new PlannerParseError(["planner action must be a JSON object"]);
  }

  const problems: string[] = [];
  const action = parsed.action;

  if (action === "tool_call") {
    checkAllowedKeys(parsed, ["action", "tool", "args", "rationale"], problems);
    const tool = parsed.tool;
    if (typeof tool !== "string" || tool.trim().length === 0 || tool.length > MAX_PLANNER_TOOL_NAME_CHARS) {
      problems.push(`tool must be a 1–${MAX_PLANNER_TOOL_NAME_CHARS} char non-empty string`);
    }
    const args = parsed.args;
    if (!isPlainObject(args) || !isValidJsonValue(args)) {
      problems.push("args must be a plain JSON object with finite JSON values");
    }
    const rationale = parsed.rationale;
    if (typeof rationale !== "string" || rationale.trim().length === 0 || rationale.length > MAX_PLANNER_RATIONALE_CHARS) {
      problems.push(`rationale must be a 1–${MAX_PLANNER_RATIONALE_CHARS} char non-empty string`);
    }
    if (problems.length > 0) throw new PlannerParseError(problems);
    return deepFreeze({
      action: "tool_call",
      tool: (tool as string).trim(),
      args: structuredClone(args as Record<string, JsonValue>),
      rationale: (rationale as string).trim(),
    });
  }

  if (action === "finish") {
    checkAllowedKeys(parsed, ["action", "answer", "rationale"], problems);
    const answer = parsed.answer;
    if (typeof answer !== "string" || answer.trim().length === 0 || answer.length > MAX_PLANNER_ANSWER_CHARS) {
      problems.push(`answer must be a 1–${MAX_PLANNER_ANSWER_CHARS} char non-empty string`);
    }
    const rationale = parsed.rationale;
    if (typeof rationale !== "string" || rationale.trim().length === 0 || rationale.length > MAX_PLANNER_RATIONALE_CHARS) {
      problems.push(`rationale must be a 1–${MAX_PLANNER_RATIONALE_CHARS} char non-empty string`);
    }
    if (problems.length > 0) throw new PlannerParseError(problems);
    return deepFreeze({
      action: "finish",
      answer: (answer as string).trim(),
      rationale: (rationale as string).trim(),
    });
  }

  if (action === "give_up") {
    checkAllowedKeys(parsed, ["action", "reason"], problems);
    const reason = parsed.reason;
    if (typeof reason !== "string" || reason.trim().length === 0 || reason.length > MAX_PLANNER_REASON_CHARS) {
      problems.push(`reason must be a 1–${MAX_PLANNER_REASON_CHARS} char non-empty string`);
    }
    if (problems.length > 0) throw new PlannerParseError(problems);
    return deepFreeze({
      action: "give_up",
      reason: (reason as string).trim(),
    });
  }

  throw new PlannerParseError([`action must be "tool_call", "finish", or "give_up"`]);
}

/** Deterministic (tool, argHash) fingerprint for stall/oscillation detection (ADR-018 §4.2). */
export function actionFingerprint(tool: string, argHash: string | null): string | null {
  if (!tool || !argHash) return null;
  return `${tool}:${argHash}`;
}

/** True when the planner proposes the exact same (tool, argHash) back-to-back. */
export function isRepeatedAction(current: string | null, recentFingerprints: readonly string[]): boolean {
  if (current === null || recentFingerprints.length === 0) return false;
  return recentFingerprints[recentFingerprints.length - 1] === current;
}

/** Conservative fallback token estimate when a ModelProvider omits usage metrics. */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

/**
 * Pure deterministic budget check before starting a cycle or model call.
 * Returns the first exhausted LoopStopReason, or null if all budgets remain open.
 */
export function checkLoopBudgets(
  limits: LoopLimits,
  usage: LoopUsage,
  taskUsage: { readonly toolCalls: number; readonly activeMs: number },
): LoopStopReason | null {
  if (usage.cycles >= limits.maxCycles) return "budget_cycles_exhausted";
  if (usage.modelCalls >= limits.maxModelCalls) return "budget_model_calls_exhausted";
  if (taskUsage.toolCalls >= limits.maxToolCalls) return "budget_tool_calls_exhausted";
  if (usage.tokensUsed >= limits.maxTokens) return "budget_tokens_exhausted";
  if (taskUsage.activeMs >= limits.maxDurationMs) return "budget_duration_exhausted";
  if (usage.consecutiveErrors >= limits.maxConsecutiveErrors) return "consecutive_errors_exhausted";
  return null;
}

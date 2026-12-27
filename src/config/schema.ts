/**
 * Configuration loaded from environment (see .env.example).
 * No secrets committed; placeholders only.
 */

import type { AutonomyLevel } from "../core/types.js";
import type { LogLevel } from "../observability/logger.js";

/** Hard ceiling for tool calls per user turn (ADR-011). */
export const MAX_TOOL_CALLS_HARD_CAP = 3;

/** Scoped approval TTL bounds (ADR-017 Q-D): default 15 min, min 60 s, max 24 h. */
export const APPROVAL_TTL_DEFAULT_MS = 900_000;
export const APPROVAL_TTL_MIN_MS = 60_000;
export const APPROVAL_TTL_MAX_MS = 86_400_000;

/** Scoped approval risk ceiling bounds (ADR-017 SA-70, Stage 3): default 2, max 3; risk 4 never approvable. */
export const APPROVAL_MAX_RISK_DEFAULT = 2 as const;
export const APPROVAL_MAX_RISK_ABSOLUTE_MAX = 3 as const;

export function clampApprovalTtlMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isInteger(ms)) return APPROVAL_TTL_DEFAULT_MS;
  return Math.min(Math.max(ms, APPROVAL_TTL_MIN_MS), APPROVAL_TTL_MAX_MS);
}

export function clampApprovalMaxRiskConfig(n: number | undefined): 0 | 1 | 2 | 3 {
  if (n === undefined || !Number.isInteger(n)) return APPROVAL_MAX_RISK_DEFAULT;
  return Math.min(Math.max(n, 0), APPROVAL_MAX_RISK_ABSOLUTE_MAX) as 0 | 1 | 2 | 3;
}

/** Task Engine limits (ADR-014 D4). Defaults and hard bounds; values outside bounds are clamped. */
export interface TaskLimits {
  maxAttemptsPerStep: number;
  maxAttemptsTotal: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxSteps: number;
}

export const TASK_LIMIT_SPECS: Record<keyof TaskLimits, { env: string; def: number; min: number; max: number }> = {
  maxAttemptsPerStep: { env: "VANTA_TASK_MAX_ATTEMPTS_PER_STEP", def: 2, min: 1, max: 5 },
  maxAttemptsTotal: { env: "VANTA_TASK_MAX_ATTEMPTS", def: 10, min: 1, max: 50 },
  maxToolCalls: { env: "VANTA_TASK_MAX_TOOL_CALLS", def: 10, min: 0, max: 50 },
  maxDurationMs: { env: "VANTA_TASK_MAX_DURATION_MS", def: 600_000, min: 1_000, max: 3_600_000 },
  maxSteps: { env: "VANTA_TASK_MAX_STEPS", def: 20, min: 1, max: 50 },
};

export function loadTaskLimits(env: NodeJS.ProcessEnv = process.env): TaskLimits {
  const out = {} as TaskLimits;
  for (const [key, spec] of Object.entries(TASK_LIMIT_SPECS) as [keyof TaskLimits, (typeof TASK_LIMIT_SPECS)[keyof TaskLimits]][]) {
    const raw = env[spec.env];
    const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
    out[key] = Number.isInteger(n) ? Math.min(Math.max(n, spec.min), spec.max) : spec.def;
  }
  return out;
}

/** Phase 4 Bounded Autonomous Execution limits (ADR-018 P4-D5). Values outside bounds are clamped. */
export interface LoopLimits {
  maxCycles: number;
  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxTokens: number;
  maxConsecutiveErrors: number;
  maxObservationChars: number;
}

export const LOOP_LIMIT_SPECS: Record<
  "maxCycles" | "maxModelCalls" | "maxTokens" | "maxConsecutiveErrors" | "maxObservationChars",
  { env: string; def: number; min: number; max: number }
> = {
  maxCycles: { env: "VANTA_LOOP_MAX_CYCLES", def: 5, min: 1, max: 20 },
  maxModelCalls: { env: "VANTA_LOOP_MAX_MODEL_CALLS", def: 6, min: 1, max: 25 },
  maxTokens: { env: "VANTA_LOOP_MAX_TOKENS", def: 32_000, min: 1_000, max: 200_000 },
  maxConsecutiveErrors: { env: "VANTA_LOOP_MAX_CONSECUTIVE_ERRORS", def: 2, min: 1, max: 5 },
  maxObservationChars: { env: "VANTA_LOOP_MAX_OBSERVATION_CHARS", def: 12_000, min: 2_000, max: 32_000 },
};

export function clampLoopLimit(
  key: keyof typeof LOOP_LIMIT_SPECS,
  value: number | undefined,
): number {
  const spec = LOOP_LIMIT_SPECS[key];
  if (value === undefined || !Number.isInteger(value)) return spec.def;
  return Math.min(Math.max(value, spec.min), spec.max);
}

export function loadLoopLimits(env: NodeJS.ProcessEnv = process.env, taskLimits: TaskLimits = loadTaskLimits(env)): LoopLimits {
  const read = (key: keyof typeof LOOP_LIMIT_SPECS): number => {
    const spec = LOOP_LIMIT_SPECS[key];
    const raw = env[spec.env];
    const n = raw === undefined || raw.trim() === "" ? undefined : Number(raw);
    return clampLoopLimit(key, n);
  };
  return {
    maxCycles: read("maxCycles"),
    maxModelCalls: read("maxModelCalls"),
    maxToolCalls: taskLimits.maxToolCalls,
    maxDurationMs: taskLimits.maxDurationMs,
    maxTokens: read("maxTokens"),
    maxConsecutiveErrors: read("maxConsecutiveErrors"),
    maxObservationChars: read("maxObservationChars"),
  };
}

export interface VantaConfig {
  modelEndpoint: string;
  modelName: string;
  modelTimeoutMs: number;
  logLevel: LogLevel;
  autonomyLevel: AutonomyLevel;
  dataDir: string;
  dryRun: boolean;
  mcpConfigPath?: string;
  /** If set, only these tool names may ever be allowed. */
  toolAllowlist?: string[];
  /** Tool names that are always denied (wins over everything). */
  toolDenylist: string[];
  toolTimeoutMs: number;
  /** Max tool calls per turn, clamped to [0, MAX_TOOL_CALLS_HARD_CAP]. */
  maxToolCallsPerTurn: number;
  /** Task Engine limits (Phase 2). */
  taskLimits: TaskLimits;
  /** Bounded Autonomous Execution limits (Phase 4, ADR-018 P4-D5). */
  loopLimits: LoopLimits;
  /** Default scoped-approval TTL in ms, clamped to [60s, 24h] (ADR-017 Stage 3). */
  approvalTtlMs: number;
  /** Max risk eligible for scoped approval, clamped to [0, 3] (ADR-017 Stage 3). */
  approvalMaxRisk: 0 | 1 | 2 | 3;
}

function parseAutonomy(raw: string | undefined): AutonomyLevel {
  const n = Number(raw ?? "0");
  if (n === 0 || n === 1 || n === 2 || n === 3 || n === 4) {
    return n;
  }
  return 0;
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const v = (raw ?? "info").toLowerCase();
  if (v === "debug" || v === "info" || v === "warn" || v === "error") {
    return v;
  }
  return "info";
}

function parseList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) ? n : undefined;
}

/**
 * Load config from process.env using VANTA_* keys.
 * Defaults favor local Ollama + autonomy 0 + dry-run.
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VantaConfig {
  const maxCallsRaw = Number(env.VANTA_MAX_TOOL_CALLS ?? MAX_TOOL_CALLS_HARD_CAP);
  const maxToolCallsPerTurn = Number.isInteger(maxCallsRaw)
    ? Math.min(Math.max(maxCallsRaw, 0), MAX_TOOL_CALLS_HARD_CAP)
    : MAX_TOOL_CALLS_HARD_CAP;

  const taskLimits = loadTaskLimits(env);
  return {
    modelEndpoint: env.VANTA_MODEL_ENDPOINT ?? "http://127.0.0.1:11434",
    modelName: env.VANTA_MODEL_NAME ?? "llama3.2",
    modelTimeoutMs: parsePositiveInt(env.VANTA_MODEL_TIMEOUT_MS, 120_000),
    logLevel: parseLogLevel(env.VANTA_LOG_LEVEL),
    autonomyLevel: parseAutonomy(env.VANTA_AUTONOMY_LEVEL),
    dataDir: env.VANTA_DATA_DIR ?? "./data",
    dryRun: (env.VANTA_DRY_RUN ?? "true").toLowerCase() !== "false",
    mcpConfigPath: env.VANTA_MCP_CONFIG,
    toolAllowlist: parseList(env.VANTA_TOOL_ALLOWLIST),
    toolDenylist: parseList(env.VANTA_TOOL_DENYLIST) ?? [],
    toolTimeoutMs: parsePositiveInt(env.VANTA_TOOL_TIMEOUT_MS, 10_000),
    maxToolCallsPerTurn,
    taskLimits,
    loopLimits: loadLoopLimits(env, taskLimits),
    approvalTtlMs: clampApprovalTtlMs(parseOptionalInt(env.VANTA_APPROVAL_TTL_MS)),
    approvalMaxRisk: clampApprovalMaxRiskConfig(parseOptionalInt(env.VANTA_APPROVAL_MAX_RISK)),
  };
}

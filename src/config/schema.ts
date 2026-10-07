/**
 * Configuration loaded from environment (see .env.example).
 * No secrets committed; placeholders only.
 */

import type { AutonomyLevel } from "../core/types.js";
import type { LogLevel } from "../observability/logger.js";

/** Hard ceiling for tool calls per user turn (ADR-011). */
export const MAX_TOOL_CALLS_HARD_CAP = 3;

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

/**
 * Load config from process.env using VANTA_* keys.
 * Defaults favor local Ollama + autonomy 0 + dry-run.
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VantaConfig {
  const maxCallsRaw = Number(env.VANTA_MAX_TOOL_CALLS ?? MAX_TOOL_CALLS_HARD_CAP);
  const maxToolCallsPerTurn = Number.isInteger(maxCallsRaw)
    ? Math.min(Math.max(maxCallsRaw, 0), MAX_TOOL_CALLS_HARD_CAP)
    : MAX_TOOL_CALLS_HARD_CAP;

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
  };
}

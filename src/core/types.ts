/**
 * Shared primitive types for Vanta Agent OS.
 */

/** JSON-compatible value used across configs, tool I/O, and memory. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Plain JSON object. */
export type JsonObject = { [key: string]: JsonValue };

/**
 * Tool / action risk classification.
 * LEVEL 0 = read-only / no side effects
 * LEVEL 1 = local write (non-destructive)
 * LEVEL 2 = destructive local (delete/overwrite)
 * LEVEL 3 = external network / third-party
 * LEVEL 4 = high-impact (credentials, payments, system-wide) — also the
 *           default for unclassified tools (fail closed)
 */
export type RiskLevel = 0 | 1 | 2 | 3 | 4;

/**
 * Autonomy level (see ADR-012). A tool is auto-allowed when its
 * riskLevel <= autonomyLevel (and allow/deny lists permit it).
 * LEVEL 0 = auto-allow read-only (risk 0) only — default
 * LEVEL 1 = + local non-destructive writes
 * LEVEL 2 = + destructive local
 * LEVEL 3 = + external network
 * LEVEL 4 = everything (not recommended)
 * Anything above the ceiling requires human approval (no approval channel in
 * Phase 1, so it is simply not executed).
 */
export type AutonomyLevel = 0 | 1 | 2 | 3 | 4;

export function isRiskLevel(value: unknown): value is RiskLevel {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4;
}

/** Opaque correlation id for observability. */
export type CorrelationId = string;

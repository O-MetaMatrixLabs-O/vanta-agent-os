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
 * Autonomy level (ADR-012, revised 2026-10-07). Separate from risk level.
 * LEVEL 0 = manual confirmation for EVERY tool call, regardless of risk (default)
 * LEVEL N ≥ 1 = auto-allow classified tools with risk ≤ N (allow/deny lists
 *               still apply); risk > N is denied
 * Unknown or unclassified tools are denied at every level.
 */
export type AutonomyLevel = 0 | 1 | 2 | 3 | 4;

export function isRiskLevel(value: unknown): value is RiskLevel {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4;
}

/** Opaque correlation id for observability. */
export type CorrelationId = string;

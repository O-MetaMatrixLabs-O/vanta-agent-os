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

/**
 * Tool / action risk classification.
 * LEVEL 0 = read-only / no side effects
 * LEVEL 1 = local write (non-destructive)
 * LEVEL 2 = destructive local (delete/overwrite)
 * LEVEL 3 = external network / third-party
 * LEVEL 4 = high-impact (credentials, payments, system-wide)
 */
export type RiskLevel = 0 | 1 | 2 | 3 | 4;

/**
 * Human-in-the-loop autonomy levels (HITL).
 * LEVEL 0 = confirm every tool call
 * LEVEL 1 = auto-approve risk ≤ 0
 * LEVEL 2 = auto-approve risk ≤ 1
 * LEVEL 3 = auto-approve risk ≤ 2
 * LEVEL 4 = full autonomy (not recommended for production)
 */
export type AutonomyLevel = 0 | 1 | 2 | 3 | 4;

/** Opaque correlation id for observability. */
export type CorrelationId = string;

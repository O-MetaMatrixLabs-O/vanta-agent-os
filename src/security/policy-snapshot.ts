/**
 * Immutable policy snapshot (Stage 0 / P4, IDEA-019; Stage 2 approval ceiling).
 *
 * The single, deep-frozen source of the authorization policy inputs for a
 * process. The Permission Engine is built from it, and anything that DISPLAYS
 * policy (e.g. the autonomy level in CLI messages) reads the same object, so the
 * displayed and the enforced values cannot drift.
 *
 * This module holds data only. It makes no authorization decisions; the
 * Permission Engine remains the sole authority. There is deliberately no API to
 * change a snapshot: changing policy means restarting with different
 * configuration (ADR-014 D2: configuration, not approval).
 */

import type { AutonomyLevel } from "../core/types.js";

/** Version of the Permission Engine rule set (ADR-012). Bumped only by an ADR. */
export const POLICY_VERSION = 1 as const;

/** Approvable risk ceiling (ADR-017): default 2, absolute max 3; risk 4 is never approvable. */
export type SnapshotApprovalMaxRisk = 0 | 1 | 2 | 3;
export const DEFAULT_APPROVAL_MAX_RISK: SnapshotApprovalMaxRisk = 2;
const ABSOLUTE_MAX_RISK = 3;

export interface PolicySnapshot {
  readonly policyVersion: typeof POLICY_VERSION;
  readonly autonomyLevel: AutonomyLevel;
  /** null = unrestricted (no allowlist configured). */
  readonly allowlist: readonly string[] | null;
  readonly denylist: readonly string[];
  readonly dryRun: boolean;
  /** Max risk eligible for scoped approval (default 2, clamped to [0, 3]). */
  readonly approvalMaxRisk: SnapshotApprovalMaxRisk;
}

export interface PolicySnapshotInput {
  autonomyLevel: AutonomyLevel;
  toolAllowlist?: readonly string[];
  toolDenylist?: readonly string[];
  dryRun: boolean;
  /** Optional approval risk ceiling; defaults to 2 and clamps to [0, 3]. */
  approvalMaxRisk?: number;
}

function normalizedList(list: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(list)].sort());
}

function clampMaxRisk(n: number | undefined): SnapshotApprovalMaxRisk {
  if (n === undefined) return DEFAULT_APPROVAL_MAX_RISK;
  if (!Number.isInteger(n)) throw new TypeError(`approvalMaxRisk must be an integer, got ${n}`);
  return Math.min(Math.max(n, 0), ABSOLUTE_MAX_RISK) as SnapshotApprovalMaxRisk;
}

/** Build a deep-frozen copy. Lists are de-duplicated and sorted (set semantics). */
export function createPolicySnapshot(input: PolicySnapshotInput): PolicySnapshot {
  return Object.freeze({
    policyVersion: POLICY_VERSION,
    autonomyLevel: input.autonomyLevel,
    allowlist: input.toolAllowlist === undefined ? null : normalizedList(input.toolAllowlist),
    denylist: normalizedList(input.toolDenylist ?? []),
    dryRun: input.dryRun,
    approvalMaxRisk: clampMaxRisk(input.approvalMaxRisk),
  });
}

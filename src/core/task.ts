/**
 * Task lifecycle types for the Task Manager.
 *
 * Primary path:
 *   CREATED → PLANNING → AWAITING_APPROVAL → EXECUTING → OBSERVING → EVALUATING → COMPLETED
 *
 * Terminal / interrupt states:
 *   FAILED | BLOCKED | PAUSED | CANCELLED | RETRYING
 */

import type { JsonValue, RiskLevel } from "./types.js";

export type TaskId = string;

/**
 * Task status enum (Phase 0). Transitions are enforced by the Phase 2 Task Engine (`src/tasks/types.ts`); PLANNING, OBSERVING, EVALUATING and RETRYING are reserved.
 */
export enum TaskStatus {
  CREATED = "CREATED",
  PLANNING = "PLANNING",
  AWAITING_APPROVAL = "AWAITING_APPROVAL",
  EXECUTING = "EXECUTING",
  OBSERVING = "OBSERVING",
  EVALUATING = "EVALUATING",
  COMPLETED = "COMPLETED",
  FAILED = "FAILED",
  BLOCKED = "BLOCKED",
  PAUSED = "PAUSED",
  CANCELLED = "CANCELLED",
  RETRYING = "RETRYING",
}

/** Budgets that bound autonomous work (tokens, steps, wall time, cost). */
export interface TaskBudget {
  /** Max model tokens for this task (optional). */
  maxTokens?: number;
  /** Max tool / step invocations. */
  maxSteps?: number;
  /** Wall-clock limit in milliseconds. */
  maxDurationMs?: number;
  /** Soft cost ceiling in abstract units (Phase 4+). */
  maxCostUnits?: number;
}

/** Task record — Phase 0 shape only. */
export interface Task {
  id: TaskId;
  status: TaskStatus;
  goal: string;
  createdAt: string;
  updatedAt: string;
  budget: TaskBudget;
  /** Highest risk level encountered or planned. */
  peakRisk?: RiskLevel;
  metadata?: Record<string, JsonValue>;
  errorMessage?: string;
}

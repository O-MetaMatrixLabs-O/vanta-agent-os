/**
 * Agent Core — central orchestration surface.
 * Phase 0: interface stubs only. No autonomous loop until Phase 4.
 */

import type { IdentityConfig } from "./identity.js";
import type { Task, TaskId } from "./task.js";
import type { AutonomyLevel, CorrelationId, JsonValue } from "./types.js";

export interface AgentCoreOptions {
  identity: IdentityConfig;
  autonomyLevel: AutonomyLevel;
  dryRun: boolean;
}

export interface AgentRunResult {
  taskId: TaskId;
  correlationId: CorrelationId;
  status: Task["status"];
  summary?: string;
  data?: JsonValue;
}

/**
 * AgentCore coordinates planning, permissions, tools, and observation.
 * Implementations must not self-authorize tool calls — PermissionEngine owns that.
 */
export interface AgentCore {
  readonly options: AgentCoreOptions;

  /** Create a task from a user goal (no execution yet). */
  createTask(goal: string): Promise<Task>;

  /** Run one bounded step for a task (Phase 1+). Phase 0 stubs throw. */
  step(taskId: TaskId): Promise<AgentRunResult>;

  /** Pause a running or planned task. */
  pause(taskId: TaskId): Promise<Task>;

  /** Cancel a task. */
  cancel(taskId: TaskId): Promise<Task>;
}

/**
 * Stub AgentCore — documents the contract; methods throw until Phase 1+.
 */
export class StubAgentCore implements AgentCore {
  constructor(public readonly options: AgentCoreOptions) {}

  async createTask(_goal: string): Promise<Task> {
    throw new Error("StubAgentCore.createTask: not implemented until Phase 1+");
  }

  async step(_taskId: TaskId): Promise<AgentRunResult> {
    throw new Error("StubAgentCore.step: not implemented until Phase 1+");
  }

  async pause(_taskId: TaskId): Promise<Task> {
    throw new Error("StubAgentCore.pause: not implemented (reserved for a future autonomous-execution phase; bounded tasks use the Task Engine)");
  }

  async cancel(_taskId: TaskId): Promise<Task> {
    throw new Error("StubAgentCore.cancel: not implemented (reserved for a future autonomous-execution phase; bounded tasks use the Task Engine)");
  }
}

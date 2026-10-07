import { describe, expect, it } from "vitest";
import { TaskStatus } from "../../src/core/task.js";
import {
  canTransition,
  InvalidTransitionError,
  parseTaskDefinition,
  reduce,
  TaskDefinitionError,
  TRANSITIONS,
  type Phase2TaskStatus,
  type TaskRecord,
} from "../../src/tasks/types.js";

const ALL = Object.keys(TRANSITIONS) as Phase2TaskStatus[];

function record(status: Phase2TaskStatus): TaskRecord {
  return {
    id: "t-test-00000000",
    name: "x",
    definition: { name: "x", steps: [{ kind: "model", id: "m", prompt: "p" }] },
    status,
    createdAt: 0,
    updatedAt: 0,
    limits: { maxAttemptsPerStep: 2, maxAttemptsTotal: 10, maxToolCalls: 10, maxDurationMs: 600000, maxSteps: 20 },
    usage: { attemptsTotal: 0, toolCalls: 0, activeMs: 0 },
    steps: [{ id: "m", kind: "model", status: "PENDING", attempts: 0 }],
  };
}

describe("task state machine (ADR-014 §1)", () => {
  it("T1 every allowed transition succeeds via the reducer", () => {
    for (const from of ALL)
      for (const to of TRANSITIONS[from]) {
        const next = reduce(record(from), { type: "status", at: 1, to });
        expect(next.status).toBe(to);
      }
  });

  it("T2 every forbidden pair throws (terminal states, BLOCKED has no exits, reserved states)", () => {
    let forbidden = 0;
    for (const from of ALL)
      for (const to of ALL) {
        if (canTransition(from, to)) continue;
        forbidden++;
        expect(() => reduce(record(from), { type: "status", at: 1, to })).toThrow(InvalidTransitionError);
      }
    expect(forbidden).toBeGreaterThan(40);
    expect(TRANSITIONS[TaskStatus.BLOCKED]).toEqual([]);
    expect(canTransition(TaskStatus.BLOCKED, TaskStatus.CANCELLED)).toBe(false);
    expect(canTransition(TaskStatus.BLOCKED, TaskStatus.EXECUTING)).toBe(false);
    expect(() =>
      reduce(record(TaskStatus.EXECUTING), { type: "status", at: 1, to: TaskStatus.PLANNING as unknown as Phase2TaskStatus }),
    ).toThrow(InvalidTransitionError);
  });

  it("T27 $fromStep must reference an earlier step; definitions are strict and immutable", () => {
    const bad = (steps: unknown[]) => () => parseTaskDefinition({ name: "x", steps }, 20);
    expect(bad([{ kind: "tool", id: "a", tool: "read_a", args: { text: { $fromStep: "b" } } }, { kind: "model", id: "b", prompt: "p" }])).toThrow(TaskDefinitionError);
    expect(bad([{ kind: "tool", id: "a", tool: "read_a", args: { text: { $fromStep: "nope" } } }])).toThrow(/earlier step/);
    expect(bad([{ kind: "tool", id: "a", tool: "read_a", args: { text: { $fromStep: "a", x: 1 } } }])).toThrow(/malformed/);
    expect(bad([{ kind: "model", id: "a", prompt: "p", steps: [] }])).toThrow(/unknown key/);
    expect(bad([{ kind: "model", id: "a", prompt: "p" }, { kind: "model", id: "a", prompt: "q" }])).toThrow(/duplicated/);
    expect(bad([{ kind: "shell", id: "a" }])).toThrow(/kind/);
    expect(() => parseTaskDefinition({ name: "x", steps: Array.from({ length: 3 }, (_, i) => ({ kind: "model", id: `s${i}`, prompt: "p" })) }, 2)).toThrow(/too many steps/);
    const ok = parseTaskDefinition({ name: "x", steps: [{ kind: "model", id: "a", prompt: "p" }, { kind: "tool", id: "b", tool: "read_a", args: { text: { $fromStep: "a" } } }] }, 20);
    expect(Object.isFrozen(ok.steps)).toBe(true);
  });
});

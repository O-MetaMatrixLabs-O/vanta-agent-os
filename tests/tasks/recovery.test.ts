import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TaskStatus } from "../../src/core/task.js";
import { flush, hangUntilAbort, makeEnv, type ToolCallRecord } from "./helpers.js";

const crash = (dir: string, id: string) => rmSync(join(dir, "tasks", id, "lock")); // the process "died"

async function runUntilInFlight(toolName: string, steps: unknown[]) {
  const env = makeEnv({ autonomy: 1, handlers: { [toolName]: hangUntilAbort() } });
  const t = env.engine.create({ name: "r", steps });
  void env.engine.start(t.id); // never settles: simulates the crashed process
  for (let i = 0; i < 100 && env.calls.length === 0; i++) await flush();
  expect(env.calls).toHaveLength(1);
  crash(env.dir, t.id);
  return { env, id: t.id };
}

describe("crash recovery (ADR-014 §6, D5)", () => {
  it("T8 crash during a non-idempotent tool → BLOCKED on recovery, no re-execution ever", async () => {
    const { env, id } = await runUntilInFlight("write_x", [{ kind: "tool", id: "w", tool: "write_x", args: {} }]);
    const calls: ToolCallRecord[] = [];
    const next = makeEnv({ dir: env.dir, autonomy: 4, calls });
    expect(next.engine.get(id).status).toBe(TaskStatus.EXECUTING); // reading never recovers/executes
    // (1) the 'sent' checkpoint was durably persisted by the real run before the call, with no result after it
    const before = next.store.readEvents(id);
    expect(before.some((e) => e.type === "step_dispatched" && e.stepId === "w")).toBe(true);
    expect(before.some((e) => e.type === "step_finished")).toBe(false);
    // (2)+(3) recovery → BLOCKED + outcomeUnknown
    const r = await next.engine.resume(id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    // (4) never auto-retried or re-run, including after further resumes
    expect((await next.engine.resume(id)).status).toBe(TaskStatus.BLOCKED);
    expect(calls).toHaveLength(0);
    expect(env.calls).toHaveLength(1); // the one original (crashed) call; unchanged
  });

  it("T7 (ADR-014 A4) crash during a dispatched idempotent tool → BLOCKED (outcomeUnknown), no re-execution on resume", async () => {
    const { env, id } = await runUntilInFlight("read_a", [{ kind: "tool", id: "a", tool: "read_a", args: {} }]);
    const calls: ToolCallRecord[] = [];
    const next = makeEnv({ dir: env.dir, autonomy: 1, calls });
    expect(next.engine.get(id).status).toBe(TaskStatus.EXECUTING);
    expect(calls).toHaveLength(0);
    const r = await next.engine.resume(id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true, attempts: 1 });
    expect(calls).toHaveLength(0);
    expect((await next.engine.resume(id)).status).toBe(TaskStatus.BLOCKED);
    expect(calls).toHaveLength(0);
  });

  it("T17 no duplicate execution: completed steps are never re-run after pre-dispatch crash + resume", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create({ name: "r", steps: ["1", "2", "3"].map((x) => ({ kind: "tool", id: `s${x}`, tool: "read_a", args: { text: x } })) });
    // Simulate s1 succeeded, s2 started (dispatched: false) when process crashed.
    env.store.append(t.id, { type: "status", at: 1, to: TaskStatus.EXECUTING });
    env.store.append(t.id, { type: "step_started", at: 2, stepId: "s1", attempt: 1, idempotent: true });
    env.store.append(t.id, { type: "step_dispatched", at: 3, stepId: "s1", attempt: 1 });
    env.store.append(t.id, { type: "step_finished", at: 4, stepId: "s1", status: "SUCCEEDED", countsAttempt: true, toolCall: true, activeMs: 1, output: "ok" });
    env.store.append(t.id, { type: "step_started", at: 5, stepId: "s2", attempt: 1, idempotent: true });
    const next = makeEnv({ dir: env.dir, autonomy: 1, calls: env.calls });
    expect((await next.engine.resume(t.id)).status).toBe(TaskStatus.COMPLETED);
    expect(env.calls.map((c) => c.args.text)).toEqual(["2", "3"]);
  });

  it("autonomy 0 resume after crash recovery (dispatched → BLOCKED; pre-dispatch → AWAITING_APPROVAL) never executes a tool", async () => {
    const { env, id } = await runUntilInFlight("read_a", [{ kind: "tool", id: "a", tool: "read_a", args: {} }]);
    const calls: ToolCallRecord[] = [];
    const next = makeEnv({ dir: env.dir, autonomy: 0, calls });
    expect((await next.engine.resume(id)).status).toBe(TaskStatus.BLOCKED);
    expect(calls).toHaveLength(0);

    // Pre-dispatch crash at autonomy 0 recovers to PAUSED and then stops at AWAITING_APPROVAL with 0 executions.
    const pre = env.engine.create({ name: "pre", steps: [{ kind: "tool", id: "a", tool: "read_a", args: {} }] });
    env.store.append(pre.id, { type: "status", at: 1, to: TaskStatus.EXECUTING });
    env.store.append(pre.id, { type: "step_started", at: 2, stepId: "a", attempt: 1, idempotent: true });
    expect((await next.engine.resume(pre.id)).status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(calls).toHaveLength(0);
  });
});

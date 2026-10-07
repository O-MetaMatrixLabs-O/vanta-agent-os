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

  it("T7 crash during an idempotent tool → PAUSED, no execution on read; explicit resume re-runs it", async () => {
    const { env, id } = await runUntilInFlight("read_a", [{ kind: "tool", id: "a", tool: "read_a", args: {} }]);
    const calls: ToolCallRecord[] = [];
    const next = makeEnv({ dir: env.dir, autonomy: 1, calls });
    expect(next.engine.get(id).status).toBe(TaskStatus.EXECUTING);
    expect(calls).toHaveLength(0);
    const r = await next.engine.resume(id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(r.steps[0]!.attempts).toBe(2); // interrupted attempt is counted
    expect(next.store.readEvents(id).some((e) => e.type === "status" && e.to === TaskStatus.PAUSED && e.reason === "recovered_after_crash")).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("T17 no duplicate execution: completed steps are never re-run after crash + resume", async () => {
    let n = 0;
    const env = makeEnv({ autonomy: 1, handlers: { read_a: (a, c) => (a.text === "2" && ++n === 1 ? hangUntilAbort()(a, c) : { isError: false, content: "ok" }) } });
    const t = env.engine.create({ name: "r", steps: ["1", "2", "3"].map((x) => ({ kind: "tool", id: `s${x}`, tool: "read_a", args: { text: x } })) });
    void env.engine.start(t.id);
    for (let i = 0; i < 100 && env.calls.length < 2; i++) await flush();
    crash(env.dir, t.id);
    const next = makeEnv({ dir: env.dir, autonomy: 1, calls: env.calls });
    expect((await next.engine.resume(t.id)).status).toBe(TaskStatus.COMPLETED);
    expect(env.calls.map((c) => c.args.text)).toEqual(["1", "2", "2", "3"]);
  });

  it("autonomy 0 resume after crash recovery still never executes a tool", async () => {
    const { env, id } = await runUntilInFlight("read_a", [{ kind: "tool", id: "a", tool: "read_a", args: {} }]);
    const calls: ToolCallRecord[] = [];
    const next = makeEnv({ dir: env.dir, autonomy: 0, calls });
    expect((await next.engine.resume(id)).status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(calls).toHaveLength(0);
  });
});

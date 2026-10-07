import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EXIT_INVALID_STATE, EXIT_LOCKED, taskMain } from "../../src/cli-task.js";
import { TaskStatus } from "../../src/core/task.js";
import { TaskEngineError } from "../../src/tasks/engine.js";
import type { ToolExecutionOutput } from "../../src/tools/orchestrator.js";
import { fakeLockEnv, flush, hangUntilAbort, makeEnv } from "./helpers.js";

const steps = [
  { kind: "tool", id: "a", tool: "write_x", args: { text: "a" } },
  { kind: "tool", id: "b", tool: "write_x", args: { text: "b" } },
];
const waitFor = async (c: () => boolean) => {
  for (let i = 0; i < 300 && !c(); i++) await flush();
  expect(c()).toBe(true);
};

/** A tool that blocks until released by the test (NOT on abort). */
function gate() {
  let release!: (o: ToolExecutionOutput) => void;
  let started = false;
  const handler = () => {
    started = true;
    return new Promise<ToolExecutionOutput>((r) => (release = r));
  };
  return { handler, release: (o: ToolExecutionOutput) => release(o), started: () => started };
}

describe("task pause (addendum 2026-10-07)", () => {
  it("PAUSE-1 cross-process: request is persisted, in-flight non-idempotent tool is NOT aborted, its result is recorded, PAUSED at the boundary, resume continues", async () => {
    const g = gate();
    const owner = makeEnv({ autonomy: 1, handlers: { write_x: (a) => (a.text === "a" ? g.handler() : { isError: false, content: "b-ok" }) } });
    const t = owner.engine.create({ name: "p", steps });
    const running = owner.engine.start(t.id);
    await waitFor(g.started);

    const other = makeEnv({ dir: owner.dir, autonomy: 1 }); // "another process": separate engine + store
    expect(await other.engine.pause(t.id)).toEqual({ kind: "requested", status: TaskStatus.EXECUTING });
    expect(existsSync(join(owner.dir, "tasks", t.id, "control", "pause-request"))).toBe(true);
    expect(other.store.readEvents(t.id).some((e) => e.type === "pause_request_consumed")).toBe(false); // requester never writes events

    await flush();
    expect(owner.calls[0]!.signal.aborted).toBe(false);
    g.release({ isError: false, content: "a-ok" });
    const r = await running;
    expect(r.status).toBe(TaskStatus.PAUSED);
    expect(r.statusReason).toBe("paused_by_request");
    expect(r.steps.map((s) => [s.status, s.output])).toEqual([["SUCCEEDED", "a-ok"], ["PENDING", undefined]]);
    expect(r.steps[0]!.outcomeUnknown).toBeUndefined();
    expect(owner.calls).toHaveLength(1);
    expect(existsSync(join(owner.dir, "tasks", t.id, "control", "pause-request"))).toBe(false);
    expect(makeEnv({ dir: owner.dir }).engine.get(t.id).status).toBe(TaskStatus.PAUSED); // persisted

    const done = await owner.engine.resume(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(owner.calls.map((c) => c.args.text)).toEqual(["a", "b"]);
  });

  it("PAUSE-2 not running (owner crashed, stale lock) → lock reclaimed and direct transition to PAUSED", async () => {
    const crashedEnv = fakeLockEnv({ pid: 400 });
    const owner = makeEnv({ autonomy: 1, lockEnv: crashedEnv, handlers: { write_x: hangUntilAbort() } });
    const t = owner.engine.create({ name: "p", steps: [{ kind: "tool", id: "a", tool: "read_a", args: {} }] });
    owner.store.append(t.id, { type: "status", at: 1, to: TaskStatus.EXECUTING }); // crashed between steps
    owner.store.acquire(t.id); // lock left behind by pid 400
    const other = makeEnv({ dir: owner.dir, autonomy: 1, lockEnv: fakeLockEnv({ pid: 401, live: { 400: "dead" } }) });
    const r = await other.engine.pause(t.id);
    expect(r).toMatchObject({ kind: "applied", status: TaskStatus.PAUSED });
    expect(other.store.readEvents(t.id).some((e) => e.type === "lock_reclaimed")).toBe(true);
    expect(other.calls).toHaveLength(0);
    expect(await other.engine.pause(t.id)).toEqual({ kind: "noop", status: TaskStatus.PAUSED });
    expect((await other.engine.resume(t.id)).status).toBe(TaskStatus.COMPLETED);
  });

  it("PAUSE-3 non-running with a dispatched non-idempotent step → recovery yields BLOCKED, never PAUSED", async () => {
    const owner = makeEnv({ autonomy: 1 });
    const t = owner.engine.create({ name: "p", steps });
    owner.store.append(t.id, { type: "status", at: 1, to: TaskStatus.EXECUTING });
    owner.store.append(t.id, { type: "step_started", at: 2, stepId: "a", attempt: 1, idempotent: false });
    owner.store.append(t.id, { type: "step_dispatched", at: 3, stepId: "a", attempt: 1 });
    const r = await owner.engine.pause(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(owner.calls).toHaveLength(0);
  });

  it("PAUSE-4 invalid states are rejected: CREATED, AWAITING_APPROVAL, COMPLETED, BLOCKED", async () => {
    const env = makeEnv({ autonomy: 0 });
    const created = env.engine.create({ name: "p", steps });
    await expect(env.engine.pause(created.id)).rejects.toThrow(TaskEngineError);
    const waiting = env.engine.create({ name: "p", steps });
    await env.engine.start(waiting.id);
    await expect(env.engine.pause(waiting.id)).rejects.toThrow(/AWAITING_APPROVAL/);
    const m = makeEnv({ dir: env.dir, autonomy: 1 });
    const done = m.engine.create({ name: "p", steps: [{ kind: "tool", id: "a", tool: "read_a", args: {} }] });
    await m.engine.start(done.id);
    await expect(m.engine.pause(done.id)).rejects.toThrow(/COMPLETED/);
    const blocked = makeEnv({ dir: env.dir, autonomy: 1, toolTimeoutMs: 20, handlers: { write_x: hangUntilAbort() } });
    const b = blocked.engine.create({ name: "p", steps });
    expect((await blocked.engine.start(b.id)).status).toBe(TaskStatus.BLOCKED);
    await expect(blocked.engine.pause(b.id)).rejects.toThrow(/BLOCKED/);
  });

  it("PAUSE-5 a leftover pause request from before a run does not pause the next run", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create({ name: "p", steps });
    env.store.requestPause(t.id, 0);
    expect((await env.engine.start(t.id)).status).toBe(TaskStatus.COMPLETED);
  });

  it("PAUSE-CLI exit codes: requested 0, invalid state 6, lock held 7", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const g = gate();
      const owner = makeEnv({ autonomy: 1, handlers: { write_x: g.handler } });
      const t = owner.engine.create({ name: "p", steps });
      const running = owner.engine.start(t.id);
      await waitFor(g.started);
      const other = makeEnv({ dir: owner.dir, autonomy: 1 });
      expect(await taskMain(["pause", t.id], async () => other.engine, 1)).toBe(0);
      expect(await taskMain(["resume", t.id], async () => other.engine, 1)).toBe(EXIT_LOCKED);
      g.release({ isError: false, content: "ok" });
      expect((await running).status).toBe(TaskStatus.PAUSED);
      expect(await taskMain(["pause", t.id], async () => other.engine, 1)).toBe(0); // no-op
      const c = other.engine.create({ name: "p", steps });
      expect(await taskMain(["pause", c.id], async () => other.engine, 1)).toBe(EXIT_INVALID_STATE);
      expect(String(err.mock.calls.map((x) => x[0]).join(""))).toMatch(/next step boundary/);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });
});


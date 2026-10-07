import { appendFileSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatTask } from "../../src/cli-task.js";
import { TaskStatus } from "../../src/core/task.js";
import { VantaRuntime } from "../../src/core/runtime.js";
import { ModelError } from "../../src/model/types.js";
import { createLogger, createMemorySink } from "../../src/observability/logger.js";
import { FakeClock } from "../../src/tasks/clock.js";
import { TaskEngine } from "../../src/tasks/engine.js";
import { FileTaskStore, ShortWriteError, TaskLockedError, TaskStoreError } from "../../src/tasks/store.js";
import { createHarness, ScriptedModelProvider } from "../helpers/fakes.js";
import { acquireLock } from "../../src/tasks/lock.js";
import { DEFAULT_LIMITS, fakeLockEnv, makeEnv, tmpDataDir } from "./helpers.js";

const DEF = { name: "h", steps: [{ kind: "tool", id: "a", tool: "read_a", args: {} }] };
const logOf = (dir: string, id: string) => join(dir, "tasks", id, "events.jsonl");

describe("Phase 2.1 C1: crash-safe event-log tail repair", () => {
  it("C1-1 torn final line (no newline) → resume trims it under the lock, records log_tail_repaired, reload succeeds", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create(DEF);
    appendFileSync(logOf(env.dir, t.id), '{"type":"status","at":1,"to":"EXEC');
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    const reloaded = new FileTaskStore(env.dir).load(t.id);
    expect(reloaded).toEqual(r);
    const ev = env.store.readEvents(t.id).find((e) => e.type === "log_tail_repaired");
    expect(ev).toMatchObject({ bytesRemoved: 34, fragment: '{"type":"status","at":1,"to":"EXEC' });
    expect(readFileSync(logOf(env.dir, t.id), "utf8").endsWith("\n")).toBe(true);
  });

  it("C1-2 newline-terminated but unparsable final line is also trimmed", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create(DEF);
    appendFileSync(logOf(env.dir, t.id), '{"type":"sta\n');
    expect((await env.engine.start(t.id)).status).toBe(TaskStatus.COMPLETED);
    expect(env.store.load(t.id).status).toBe(TaskStatus.COMPLETED);
    expect(env.store.readEvents(t.id).filter((e) => e.type === "log_tail_repaired")).toHaveLength(1);
  });

  it("C1-3 corruption in the MIDDLE of the log is still a hard failure and is NOT trimmed", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create(DEF);
    const p = logOf(env.dir, t.id);
    const lines = readFileSync(p, "utf8");
    writeFileSync(p, `${lines}garbage-line\n{"type":"active_time","at":2,"ms":0}\n`);
    const before = readFileSync(p, "utf8");
    await expect(env.engine.start(t.id)).rejects.toThrow(TaskStoreError);
    expect(readFileSync(p, "utf8")).toBe(before);
    expect(env.calls).toHaveLength(0);
  });

  it("C1-4 short writes are errors (append and snapshot), never silently accepted", () => {
    const dir = tmpDataDir();
    const shortStore = new FileTaskStore(dir, undefined, { write: (fd, d) => writeSync(fd, d.slice(0, 5)) });
    const env = makeEnv({ dir });
    const engine = new TaskEngine({ store: shortStore, tools: env.orchestrator, toolMetadata: env.registry, limits: DEFAULT_LIMITS, clock: new FakeClock() });
    expect(() => engine.create(DEF)).toThrow(ShortWriteError);
    const id = new FileTaskStore(dir).list()[0]!;
    expect(readFileSync(logOf(dir, id), "utf8")).toHaveLength(5); // the torn bytes, never reported as success
    expect(() => shortStore.writeSnapshot(id, { name: "long enough payload" } as never)).toThrow(ShortWriteError);
    // the next lock owner trims the partial line
    new FileTaskStore(dir).acquire(id).release();
    expect(statSync(logOf(dir, id)).size).toBe(0);
  });

  it("C1-5 trimming happens only under the lock: reads never modify, and a refused lock leaves the file untouched", () => {
    const env = makeEnv({ autonomy: 1, lockEnv: fakeLockEnv({ pid: 500 }) });
    const t = env.engine.create(DEF);
    const p = logOf(env.dir, t.id);
    appendFileSync(p, '{"torn');
    const size = statSync(p).size;
    env.store.load(t.id);
    env.store.readEvents(t.id);
    expect(statSync(p).size).toBe(size);
    acquireLock(join(env.dir, "tasks", t.id, "lock"), fakeLockEnv({ pid: 500 })); // live owner holds the lock (raw, no store)
    const other = new FileTaskStore(env.dir, fakeLockEnv({ pid: 501, live: { 500: "alive" }, start: { 500: "1000" } }));
    expect(() => other.acquire(t.id)).toThrow(TaskLockedError);
    expect(statSync(p).size).toBe(size);
  });
});

describe("Phase 2.1 P5: model-step logs are linked to task, step, attempt", () => {
  it("P5-1 every model-step log record carries taskId, stepId and attempt (including retries)", async () => {
    const { sink, entries } = createMemorySink();
    const logger = createLogger({ level: "debug", sink });
    const h = createHarness({});
    const model = new ScriptedModelProvider([() => { throw new ModelError("UNAVAILABLE", "down"); }, { content: "ok" }]);
    const runtime = new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator, logger });
    const engine = new TaskEngine({ store: new FileTaskStore(tmpDataDir()), tools: h.orchestrator, toolMetadata: h.registry, model: runtime, limits: DEFAULT_LIMITS, clock: new FakeClock() });
    const t = engine.create({ name: "m", steps: [{ kind: "model", id: "think", prompt: "hi" }] });
    expect((await engine.start(t.id)).status).toBe(TaskStatus.COMPLETED);
    const turnLogs = entries.filter((e) => e.turnId !== undefined);
    expect(turnLogs.length).toBeGreaterThan(0);
    for (const e of turnLogs) expect(e).toMatchObject({ taskId: t.id, stepId: "think" });
    expect(new Set(turnLogs.map((e) => e.attempt))).toEqual(new Set([1, 2]));
  });

  it("P5-2 logContext is log-only: a plain runTurn is unaffected", async () => {
    const { sink, entries } = createMemorySink();
    const h = createHarness({});
    const runtime = new VantaRuntime({ model: new ScriptedModelProvider([{ content: "x" }]), registry: h.registry, orchestrator: h.orchestrator, logger: createLogger({ level: "debug", sink }) });
    await runtime.runTurn("hi", { toolsEnabled: false });
    expect(entries.every((e) => e.taskId === undefined && e.stepId === undefined)).toBe(true);
  });
});

describe("Phase 2.1 P6: simulated (dry-run) steps are marked, not disguised as real success", () => {
  it("P6-1 dry-run step is SUCCEEDED but simulated; task flagged; consumer marked; nothing executed; status shows it; persisted", async () => {
    const env = makeEnv({ autonomy: 1, dryRun: true });
    const t = env.engine.create({
      name: "sim",
      steps: [
        { kind: "tool", id: "w", tool: "write_x", args: { text: "x" } },
        { kind: "tool", id: "r", tool: "read_a", args: { text: { $fromStep: "w" } } },
      ],
    });
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED); // dry-run semantics unchanged
    expect(r.simulated).toBe(true);
    expect(r.steps[0]).toMatchObject({ status: "SUCCEEDED", simulated: true, lastResultStatus: "dry_run_simulated" });
    expect(r.steps[1]).toMatchObject({ status: "SUCCEEDED", usedSimulatedInput: true });
    expect(r.steps[1]!.simulated).toBeUndefined(); // risk-0 read really ran
    expect(r.usage.toolCalls).toBe(1);
    expect(env.calls.map((c) => c.name)).toEqual(["read_a"]);
    expect(new FileTaskStore(env.dir).load(t.id)).toMatchObject({ simulated: true });
    const text = formatTask(r);
    expect(text).toMatch(/\[SIMULATED: contains dry-run steps that were NOT executed\]/);
    expect(text).toMatch(/- w \[tool\] SUCCEEDED .*SIMULATED \(dry-run; not executed\)/);
    expect(text).toMatch(/- r \[tool\] SUCCEEDED .*input-from-simulated-step/);
  });

  it("P6-2 real execution carries no simulation marker", async () => {
    const env = makeEnv({ autonomy: 1, dryRun: false });
    const r = await env.engine.start(env.engine.create({ name: "real", steps: [{ kind: "tool", id: "w", tool: "write_x", args: {} }] }).id);
    expect(r.simulated).toBeUndefined();
    expect(r.steps[0]!.simulated).toBeUndefined();
    expect(formatTask(r)).not.toMatch(/SIMULATED/);
  });
});

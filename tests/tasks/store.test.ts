import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TaskStatus } from "../../src/core/task.js";
import { FileTaskStore, TaskLockedError, TaskStoreError } from "../../src/tasks/store.js";
import { replay } from "../../src/tasks/types.js";
import { makeEnv } from "./helpers.js";

const DEF = { name: "two", steps: [{ kind: "tool", id: "a", tool: "read_a", args: {} }, { kind: "tool", id: "b", tool: "read_a", args: {} }] };

describe("file task store (ADR-014 §2, D7)", () => {
  it("T3 persistence round-trip: replay(events) equals snapshot and a fresh store reads the same record", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create(DEF);
    const done = await env.engine.start(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    const dir = join(env.dir, "tasks", t.id);
    const snapshot = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
    expect(replay(env.store.readEvents(t.id))).toEqual(snapshot);
    expect(new FileTaskStore(env.dir).load(t.id)).toEqual(done);
  });

  it("T4 snapshot write is atomic: a leftover tmp file does not affect the record; events rebuild it", () => {
    const env = makeEnv({});
    const t = env.engine.create(DEF);
    const dir = join(env.dir, "tasks", t.id);
    writeFileSync(join(dir, "task.json.999.tmp"), "{partial");
    writeFileSync(join(dir, "task.json"), "garbage-from-crash");
    expect(env.store.load(t.id)).toEqual(t); // source of truth is events.jsonl
  });

  it("T5 torn final line is ignored; a corrupt middle line makes the task unreadable", () => {
    const env = makeEnv({});
    const t = env.engine.create(DEF);
    const log = join(env.dir, "tasks", t.id, "events.jsonl");
    appendFileSync(log, '{"type":"status","at":1,"to":"EXEC');
    expect(env.store.load(t.id).status).toBe(TaskStatus.CREATED);
    appendFileSync(log, '\n{"type":"active_time","at":2,"ms":0}\n');
    expect(() => env.store.load(t.id)).toThrow(TaskStoreError);
  });

  it("T6 lockfile: a second writer on the same task fails clearly", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create(DEF);
    const release = env.store.lock(t.id);
    await expect(env.engine.start(t.id)).rejects.toThrow(TaskLockedError);
    release();
    expect((await env.engine.start(t.id)).status).toBe(TaskStatus.COMPLETED);
  });

  it("stores data under VANTA_DATA_DIR/tasks and rejects path-like ids", () => {
    const env = makeEnv({});
    const t = env.engine.create(DEF);
    expect(env.store.root).toBe(join(env.dir, "tasks"));
    expect(env.store.list()).toEqual([t.id]);
    expect(() => env.store.load("../etc")).toThrow(/invalid task id/);
  });
});

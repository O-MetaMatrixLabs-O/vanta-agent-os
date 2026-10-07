import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TaskStatus } from "../../src/core/task.js";
import { acquireLock, assessLock, linuxStartTime, LockHeldError, parseLockOwner, processLiveness, releaseLock, type LockOwner } from "../../src/tasks/lock.js";
import { fakeLockEnv, makeEnv, tmpDataDir } from "./helpers.js";

function lockAt(owner: Partial<LockOwner>): string {
  const dir = join(tmpDataDir(), "t");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "lock");
  writeFileSync(p, JSON.stringify({ ownerId: "old-owner", pid: 200, hostname: "host-a", startTime: "500", createdAt: 0, ...owner }));
  return p;
}

describe("task lock: stale detection and safe reclaim (addendum 2026-10-07)", () => {
  it("LOCK-1 an active owner (same host, pid alive, same start time) is refused", () => {
    const p = lockAt({});
    const env = fakeLockEnv({ live: { 200: "alive" }, start: { 200: "500" } });
    expect(() => acquireLock(p, env)).toThrow(LockHeldError);
    expect(parseLockOwner(readFileSync(p, "utf8"))?.ownerId).toBe("old-owner");
  });

  it("LOCK-2 a dead pid (ESRCH) on the same host is reclaimed", () => {
    const p = lockAt({});
    const l = acquireLock(p, fakeLockEnv({ live: { 200: "dead" } }));
    expect(l.reclaimed?.previousOwner.pid).toBe(200);
    expect(l.reclaimed?.reason).toMatch(/not running/);
    expect(parseLockOwner(readFileSync(p, "utf8"))?.ownerId).toBe(l.owner.ownerId);
  });

  it("LOCK-3 PID reuse (pid alive, start time differs) is reclaimed", () => {
    const p = lockAt({});
    const l = acquireLock(p, fakeLockEnv({ live: { 200: "alive" }, start: { 200: "999" } }));
    expect(l.reclaimed?.reason).toMatch(/reused/);
  });

  it("LOCK-4 a different hostname is refused even if that pid is dead locally", () => {
    const p = lockAt({ hostname: "host-b" });
    expect(() => acquireLock(p, fakeLockEnv({ live: { 200: "dead" } }))).toThrow(/another host/);
  });

  it("LOCK-5 EPERM / unknown liveness is refused", () => {
    const p = lockAt({});
    expect(() => acquireLock(p, fakeLockEnv({ live: { 200: "unknown" } }))).toThrow(/cannot be determined/);
  });

  it("LOCK-6 age alone never makes a lock stale; unknown start time with a live pid is refused", () => {
    const p = lockAt({ createdAt: 0, startTime: null });
    const env = fakeLockEnv({ live: { 200: "alive" }, start: { 200: "123" }, now: 10 ** 13 });
    expect(assessLock(p, env).state).toBe("active");
    expect(() => acquireLock(p, env)).toThrow(LockHeldError);
    const q = lockAt({ createdAt: 0 });
    expect(() => acquireLock(q, fakeLockEnv({ live: { 200: "alive" }, start: { 200: null } }))).toThrow(LockHeldError);
  });

  it("LOCK-7 unrecognized (legacy/empty/partial) lock content is refused", () => {
    const p = lockAt({});
    writeFileSync(p, "12345\n");
    expect(() => acquireLock(p, fakeLockEnv({}))).toThrow(/unrecognized/);
    writeFileSync(p, "");
    expect(() => acquireLock(p, fakeLockEnv({}))).toThrow(LockHeldError);
  });

  it("LOCK-8 release removes only our own lock", () => {
    const p = join(tmpDataDir(), "lock");
    const l = acquireLock(p, fakeLockEnv({}));
    writeFileSync(p, JSON.stringify({ ownerId: "someone-else", pid: 1, hostname: "host-a", startTime: null, createdAt: 0 }));
    l.release();
    expect(existsSync(p)).toBe(true);
    expect(releaseLock(p, "someone-else")).toBe(true);
    expect(existsSync(p)).toBe(false);
  });

  it("LOCK-9 race: two reclaimers of the same stale lock → exactly one wins, the winner's lock survives", () => {
    const p = lockAt({});
    const envA = fakeLockEnv({ pid: 100, live: { 200: "dead" } });
    const envB = fakeLockEnv({ pid: 101, live: { 200: "dead", 100: "alive" }, start: { 100: "1000" } });
    let b: ReturnType<typeof acquireLock> | undefined;
    // A has judged the lock stale; before A moves it, B fully reclaims.
    expect(() => acquireLock(p, envA, { beforeReclaim: () => (b = acquireLock(p, envB)) })).toThrow(/another process won/);
    expect(b?.reclaimed?.previousOwner.ownerId).toBe("old-owner");
    expect(parseLockOwner(readFileSync(p, "utf8"))?.ownerId).toBe(b!.owner.ownerId);
  });

  it("LOCK-10 engine records the takeover in the task event log", async () => {
    const dead = fakeLockEnv({ pid: 300 });
    const a = makeEnv({ autonomy: 0, lockEnv: dead });
    const t = a.engine.create({ name: "x", steps: [{ kind: "tool", id: "s", tool: "read_a", args: {} }] });
    a.store.acquire(t.id); // "crashed" holder, never released
    const b = makeEnv({ dir: a.dir, autonomy: 0, lockEnv: fakeLockEnv({ pid: 301, live: { 300: "dead" } }) });
    const r = await b.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.AWAITING_APPROVAL);
    const ev = b.store.readEvents(t.id).find((e) => e.type === "lock_reclaimed");
    expect(ev).toMatchObject({ previousOwner: { pid: 300 } });
    expect(existsSync(join(a.dir, "tasks", t.id, "lock"))).toBe(false); // released on finish
  });

  it("LOCK-11 system probes: own pid is alive with a start time on Linux; a free pid is dead", () => {
    expect(processLiveness(process.pid)).toBe("alive");
    expect(processLiveness(2 ** 22 + 12345)).toBe("dead");
    if (process.platform === "linux") expect(linuxStartTime(process.pid)).toMatch(/^\d+$/);
  });
});

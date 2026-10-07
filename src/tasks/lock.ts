/**
 * Per-task single-writer lock with SAFE stale-lock recovery (ADR-014 addendum 2026-10-07).
 *
 * The lock file holds { ownerId, pid, hostname, startTime, createdAt }. It is
 * acquired with O_EXCL ("wx"). An existing lock is STALE only if ALL of:
 *   - it parses, and its hostname equals ours, AND
 *   - its pid is definitely dead (kill(pid, 0) → ESRCH), OR the pid is alive
 *     but its process start time is known on both sides and DIFFERS (PID reuse).
 * Otherwise (other host, EPERM, unknown liveness, unknown start time with a
 * live pid, unreadable content) the lock is treated as ACTIVE: conservative
 * refusal. Age alone never makes a lock stale.
 *
 * Reclaim: rename the stale lock aside (atomic; only one racer can move a
 * given file), verify the moved file is the one judged stale (ownerId), then
 * create a fresh lock with O_EXCL. If verification fails, the moved file is
 * put back with link() (which fails if a lock exists) and we refuse.
 */

import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { hostname as osHostname } from "node:os";

export interface LockOwner {
  ownerId: string;
  pid: number;
  hostname: string;
  /** Kernel process start time (Linux /proc/<pid>/stat field 22), or null if unavailable. */
  startTime: string | null;
  createdAt: number;
}

export type Liveness = "alive" | "dead" | "unknown";

/** Injectable process/host facts (hermetic tests). */
export interface LockEnvironment {
  pid: number;
  hostname(): string;
  liveness(pid: number): Liveness;
  startTime(pid: number): string | null;
  now(): number;
}

export function linuxStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces/parens: parse after the LAST ')'.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const v = rest[19]; // field 22 overall = index 19 after "state" (field 3)
    return v && /^\d+$/.test(v) ? v : null;
  } catch {
    return null; // no /proc (macOS) or restricted (some Android/Termux setups)
  }
}

export function processLiveness(pid: number): Liveness {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    return "unknown"; // EPERM (exists, not ours) or anything else: cannot conclude
  }
}

export const systemLockEnvironment: LockEnvironment = {
  pid: process.pid,
  hostname: () => osHostname(),
  liveness: processLiveness,
  startTime: linuxStartTime,
  now: () => Date.now(),
};

export type LockAssessment =
  | { state: "none" }
  | { state: "active"; owner?: LockOwner; reason: string }
  | { state: "stale"; owner: LockOwner; reason: string };

export function parseLockOwner(text: string): LockOwner | undefined {
  try {
    const o = JSON.parse(text) as Partial<LockOwner>;
    if (typeof o.ownerId === "string" && Number.isInteger(o.pid) && typeof o.hostname === "string" && (typeof o.startTime === "string" || o.startTime === null)) {
      return o as LockOwner;
    }
  } catch {
    /* fallthrough */
  }
  return undefined;
}

export function assessLock(path: string, env: LockEnvironment): LockAssessment {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" };
    return { state: "active", reason: `lock unreadable (${(err as Error).message})` };
  }
  const owner = parseLockOwner(text);
  if (!owner) return { state: "active", reason: "lock content unrecognized (legacy, empty, or partially written)" };
  if (owner.hostname !== env.hostname()) return { state: "active", owner, reason: `held by another host (${owner.hostname}); liveness cannot be checked` };
  const live = env.liveness(owner.pid);
  if (live === "dead") return { state: "stale", owner, reason: `owner pid ${owner.pid} is not running` };
  if (live === "unknown") return { state: "active", owner, reason: `liveness of pid ${owner.pid} cannot be determined` };
  const current = env.startTime(owner.pid);
  if (owner.startTime !== null && current !== null && current !== owner.startTime)
    return { state: "stale", owner, reason: `pid ${owner.pid} was reused (start time ${current} ≠ ${owner.startTime})` };
  return { state: "active", owner, reason: `owner pid ${owner.pid} is running` };
}

export class LockHeldError extends Error {
  constructor(
    readonly lockPath: string,
    readonly detail: string,
  ) {
    super(
      `task is locked: ${detail}. If you are CERTAIN no process is using this task, remove ${lockPath} manually and retry.`,
    );
    this.name = "TaskLockedError";
  }
}

export interface AcquiredLock {
  owner: LockOwner;
  /** Present if a stale lock was reclaimed. */
  reclaimed?: { previousOwner: LockOwner; reason: string };
  release(): void;
}

function writeExclusive(path: string, content: string): void {
  const fd = openSync(path, "wx");
  try {
    const wrote = writeSync(fd, content);
    if (wrote !== Buffer.byteLength(content)) throw new Error(`short write to ${path}`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function acquireLock(path: string, env: LockEnvironment, hooks: { beforeReclaim?: () => void } = {}): AcquiredLock {
  const owner: LockOwner = {
    ownerId: randomUUID(),
    pid: env.pid,
    hostname: env.hostname(),
    startTime: env.startTime(env.pid),
    createdAt: env.now(),
  };
  const content = `${JSON.stringify(owner)}\n`;
  const make = (reclaimed?: AcquiredLock["reclaimed"]): AcquiredLock => ({
    owner,
    reclaimed,
    release: () => releaseLock(path, owner.ownerId),
  });
  try {
    writeExclusive(path, content);
    return make();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const a = assessLock(path, env);
  if (a.state === "active") throw new LockHeldError(path, a.reason);
  if (a.state === "none") {
    try {
      writeExclusive(path, content);
      return make();
    } catch {
      throw new LockHeldError(path, "lock was taken concurrently");
    }
  }
  hooks.beforeReclaim?.();
  const aside = `${path}.stale-${owner.ownerId}`;
  try {
    renameSync(path, aside);
  } catch {
    throw new LockHeldError(path, "lock changed during reclaim (another process won)");
  }
  const moved = parseLockOwner(readFileSync(aside, "utf8"));
  if (moved?.ownerId !== a.owner.ownerId) {
    // We moved a lock other than the one judged stale: put it back if the slot is still free.
    try {
      linkSync(aside, path);
    } catch {
      /* someone else holds the slot; leave aside file for inspection */
    }
    rmSync(aside, { force: true });
    throw new LockHeldError(path, "lock changed during reclaim (another process won)");
  }
  rmSync(aside, { force: true });
  try {
    writeExclusive(path, content);
  } catch {
    throw new LockHeldError(path, "lock was taken concurrently during reclaim");
  }
  return make({ previousOwner: a.owner, reason: a.reason });
}

/** Remove the lock only if it is still ours. */
export function releaseLock(path: string, ownerId: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  if (parseLockOwner(text)?.ownerId !== ownerId) return false;
  rmSync(path, { force: true });
  return true;
}

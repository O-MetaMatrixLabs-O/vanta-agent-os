/**
 * File task store (ADR-014 D7): VANTA_DATA_DIR/tasks/<id>/{events.jsonl, task.json, lock}.
 *
 * - events.jsonl is append-only and the source of truth; each append is fsynced.
 * - task.json is an atomic snapshot (tmp + fsync + rename + dir fsync) for humans/status.
 * - lock is created with O_EXCL: one writer per task.
 * - A torn final line (crash mid-append) is ignored; a corrupt earlier line is an error.
 * No retention / cleanup (deferred, IDEA-012).
 */

import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync, existsSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, assessLock, LockHeldError, systemLockEnvironment, type AcquiredLock, type LockAssessment, type LockEnvironment } from "./lock.js";
import { replay, type TaskEvent, type TaskRecord } from "./types.js";

export class TaskStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskStoreError";
  }
}

/** Re-exported under the store's historical name. */
export { LockHeldError as TaskLockedError };

/** Injectable low-level write (tests simulate short writes / disk full). */
export type WriteFn = (fd: number, data: string) => number;
const defaultWrite: WriteFn = (fd, data) => writeSync(fd, data);

export class ShortWriteError extends TaskStoreError {
  constructor(path: string, wrote: number, expected: number) {
    super(`short write to ${path}: ${wrote} of ${expected} bytes`);
    this.name = "ShortWriteError";
  }
}

/** Write `data` fully or throw (a short write is an error, never silently accepted). */
export function writeAll(fd: number, data: string, path: string, write: WriteFn = defaultWrite): void {
  const expected = Buffer.byteLength(data);
  const wrote = write(fd, data);
  if (wrote !== expected) throw new ShortWriteError(path, wrote, expected);
}

export interface TailRepair {
  bytesRemoved: number;
  /** The removed partial line, truncated for the audit record. */
  fragment: string;
}

const ID_PATTERN = /^t-[0-9a-z-]{8,80}$/;

export class FileTaskStore {
  readonly root: string;
  private readonly held = new Set<() => void>();

  private readonly write: WriteFn;

  constructor(
    dataDir: string,
    private readonly lockEnv: LockEnvironment = systemLockEnvironment,
    ops: { write?: WriteFn } = {},
  ) {
    this.write = ops.write ?? defaultWrite;
    this.root = join(dataDir, "tasks");
  }

  /** Release every lock this store currently holds (exit / signal handlers). */
  releaseAll(): void {
    for (const r of [...this.held]) r();
  }

  newId(now: number): string {
    return `t-${now.toString(36)}-${randomUUID().slice(0, 8)}`;
  }

  private dir(id: string): string {
    if (!ID_PATTERN.test(id)) throw new TaskStoreError(`invalid task id "${id}"`);
    return join(this.root, id);
  }

  exists(id: string): boolean {
    return existsSync(join(this.dir(id), "events.jsonl"));
  }

  /** Create the task directory and take its lock. */
  init(id: string): void {
    mkdirSync(this.dir(id), { recursive: true });
  }

  /**
   * Acquire the task's single-writer lock (reclaiming it only if provably
   * stale). Under the lock, an unfinished final event line left by a crash is
   * trimmed (C1) so later appends cannot be glued onto it.
   */
  acquire(id: string): AcquiredLock & { tailRepair?: TailRepair } {
    const lock = acquireLock(join(this.dir(id), "lock"), this.lockEnv);
    const release = () => {
      this.held.delete(release);
      lock.release();
    };
    this.held.add(release);
    let tailRepair: TailRepair | undefined;
    try {
      tailRepair = this.repairTail(id);
    } catch (err) {
      release();
      throw err;
    }
    return { ...lock, release, tailRepair };
  }

  /**
   * Trim ONLY an unfinished final line: bytes after the last newline, or a
   * newline-terminated final line that does not parse. Corrupt lines earlier
   * in the log are left alone (and make load() fail). Call only under the lock.
   */
  private repairTail(id: string): TailRepair | undefined {
    const p = join(this.dir(id), "events.jsonl");
    if (!existsSync(p)) return undefined;
    const buf = readFileSync(p);
    if (buf.length === 0) return undefined;
    let keep: number;
    if (buf[buf.length - 1] !== 0x0a) {
      keep = buf.lastIndexOf(0x0a) + 1; // 0 if no newline at all
    } else {
      const prev = buf.lastIndexOf(0x0a, buf.length - 2) + 1;
      const last = buf.subarray(prev, buf.length - 1).toString("utf8");
      if (last.trim() === "") return undefined;
      try {
        JSON.parse(last);
        return undefined;
      } catch {
        keep = prev;
      }
    }
    const fragment = buf.subarray(keep).toString("utf8");
    const fd = openSync(p, "r+");
    try {
      ftruncateSync(fd, keep);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return { bytesRemoved: buf.length - keep, fragment: fragment.slice(0, 200) };
  }

  /** Back-compat helper: acquire and return the release function. */
  lock(id: string): () => void {
    return this.acquire(id).release;
  }

  /** Read-only lock assessment (never modifies the lock). */
  inspectLock(id: string): LockAssessment {
    return assessLock(join(this.dir(id), "lock"), this.lockEnv);
  }

  isLocked(id: string): boolean {
    return existsSync(join(this.dir(id), "lock"));
  }

  // ---- cross-process pause request (control/pause-request) ----

  /** Written by any process; consumed (deleted) only by the lock owner. Never touches events.jsonl. */
  requestPause(id: string, at: number): void {
    mkdirSync(join(this.dir(id), "control"), { recursive: true });
    writeJsonAtomic(join(this.dir(id), "control", "pause-request"), { requestedAt: at, pid: process.pid });
  }

  pauseRequest(id: string): { requestedAt?: number } | undefined {
    try {
      return JSON.parse(readFileSync(join(this.dir(id), "control", "pause-request"), "utf8")) as { requestedAt?: number };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return {}; // present but unreadable: still a request
    }
  }

  clearPauseRequest(id: string): void {
    rmSync(join(this.dir(id), "control", "pause-request"), { force: true });
  }

  append(id: string, event: TaskEvent): void {
    const fd = openSync(join(this.dir(id), "events.jsonl"), "a");
    try {
      writeAll(fd, `${JSON.stringify(event)}\n`, "events.jsonl", this.write);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  readEvents(id: string): TaskEvent[] {
    const p = join(this.dir(id), "events.jsonl");
    if (!existsSync(p)) throw new TaskStoreError(`task ${id} not found`);
    const lines = readFileSync(p, "utf8").split("\n");
    const events: TaskEvent[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      if (line.trim() === "") continue;
      try {
        events.push(JSON.parse(line) as TaskEvent);
      } catch {
        const isLast = lines.slice(i + 1).every((l) => l.trim() === "");
        if (isLast) break; // torn tail from an interrupted append
        throw new TaskStoreError(`task ${id}: corrupt event log at line ${i + 1}`);
      }
    }
    return events;
  }

  load(id: string): TaskRecord {
    return replay(this.readEvents(id));
  }

  writeSnapshot(id: string, record: TaskRecord): void {
    writeJsonAtomic(join(this.dir(id), "task.json"), record, this.write);
  }

  list(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).filter((n) => ID_PATTERN.test(n) && existsSync(join(this.root, n, "events.jsonl"))).sort();
  }
}

export function writeJsonAtomic(path: string, value: unknown, write: WriteFn = defaultWrite): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeAll(fd, `${JSON.stringify(value, null, 2)}\n`, tmp, write);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    const dfd = openSync(join(path, ".."), "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // directory fsync is best-effort on platforms that disallow it
  }
}

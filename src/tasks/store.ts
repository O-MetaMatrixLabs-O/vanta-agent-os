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
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync, existsSync } from "node:fs";
import { join } from "node:path";
import { replay, type TaskEvent, type TaskRecord } from "./types.js";

export class TaskStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskStoreError";
  }
}

export class TaskLockedError extends TaskStoreError {
  constructor(id: string) {
    super(`task ${id} is locked by another process (remove ${id}/lock only if that process is gone)`);
    this.name = "TaskLockedError";
  }
}

const ID_PATTERN = /^t-[0-9a-z-]{8,80}$/;

export class FileTaskStore {
  readonly root: string;

  constructor(dataDir: string) {
    this.root = join(dataDir, "tasks");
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

  lock(id: string): () => void {
    const p = join(this.dir(id), "lock");
    let fd: number;
    try {
      fd = openSync(p, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new TaskLockedError(id);
      throw err;
    }
    writeSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
    closeSync(fd);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      rmSync(p, { force: true });
    };
  }

  isLocked(id: string): boolean {
    return existsSync(join(this.dir(id), "lock"));
  }

  append(id: string, event: TaskEvent): void {
    const fd = openSync(join(this.dir(id), "events.jsonl"), "a");
    try {
      writeSync(fd, `${JSON.stringify(event)}\n`);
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
    writeJsonAtomic(join(this.dir(id), "task.json"), record);
  }

  list(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).filter((n) => ID_PATTERN.test(n) && existsSync(join(this.root, n, "events.jsonl"))).sort();
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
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

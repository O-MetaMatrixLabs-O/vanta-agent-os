/**
 * Memory layers — working / session / task / long-term / knowledge.
 * Kinds: episodic / semantic / preference / procedural.
 * Phase 0: types only. Persistence arrives in Phase 5.
 */

import type { JsonValue } from "../core/types.js";
import type { TaskId } from "../core/task.js";

export type MemoryLayer =
  | "working"
  | "session"
  | "task"
  | "long_term"
  | "knowledge";

export type MemoryKind =
  | "episodic"
  | "semantic"
  | "preference"
  | "procedural";

export interface MemoryRecord {
  id: string;
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  embeddingRef?: string;
  taskId?: TaskId;
  createdAt: string;
  metadata?: Record<string, JsonValue>;
}

/** Store interface — Phase 5 implements backends. */
export interface MemoryStore {
  write(record: Omit<MemoryRecord, "id" | "createdAt">): Promise<MemoryRecord>;
  read(id: string): Promise<MemoryRecord | undefined>;
  query(filter: {
    layer?: MemoryLayer;
    kind?: MemoryKind;
    taskId?: TaskId;
    limit?: number;
  }): Promise<MemoryRecord[]>;
}

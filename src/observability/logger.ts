/**
 * Structured logging + redaction stub.
 * Observability fields should support correlation across task / tool / model.
 */

import type { CorrelationId, JsonValue } from "../core/types.js";
import type { TaskId } from "../core/task.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface StructuredLog {
  level: LogLevel;
  message: string;
  timestamp: string;
  correlationId?: CorrelationId;
  taskId?: TaskId;
  toolName?: string;
  modelId?: string;
  /** Extra fields — must already be redacted by caller or redactSecrets. */
  fields?: Record<string, JsonValue>;
}

const SECRET_KEY_PATTERN =
  /(api[_-]?key|token|password|secret|authorization|credential|private[_-]?key)/i;

/**
 * Shallow redaction of common secret-looking keys in a plain object.
 * Not a security boundary — defense-in-depth for logs.
 */
export function redactSecrets(
  fields: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      out[key] = redactSecrets(value as Record<string, JsonValue>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Minimal console logger for Phase 0 smoke tests. */
export function logStructured(entry: StructuredLog): void {
  const safeFields = entry.fields ? redactSecrets(entry.fields) : undefined;
  const line = {
    ...entry,
    fields: safeFields,
  };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(line));
}

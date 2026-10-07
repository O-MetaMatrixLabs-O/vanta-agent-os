/**
 * Structured logging with redaction.
 *
 * Every entry is redacted before it reaches a sink. Default sink writes JSON
 * lines to stderr so CLI stdout stays reserved for the agent's answer.
 */

import type { CorrelationId, JsonValue } from "../core/types.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Spec fields for Phase 1 observability. All optional except level/event/timestamp. */
export interface StructuredLog {
  timestamp: string;
  level: LogLevel;
  event: string;
  message?: string;
  sessionId?: string;
  turnId?: CorrelationId;
  /** Task Engine correlation (P5): set on model-step turns. */
  taskId?: string;
  stepId?: string;
  attempt?: number;
  model?: string;
  tool?: string;
  /** Tool arguments — always redacted before emit. */
  args?: JsonValue;
  permissionDecision?: string;
  permissionReason?: string;
  status?: string;
  latencyMs?: number;
  error?: string;
  fields?: Record<string, JsonValue>;
}

export type LogInput = Omit<StructuredLog, "timestamp" | "level" | "event">;
export type LogSink = (entry: StructuredLog) => void;

export interface Logger {
  log(level: LogLevel, event: string, data?: LogInput): void;
  debug(event: string, data?: LogInput): void;
  info(event: string, data?: LogInput): void;
  warn(event: string, data?: LogInput): void;
  error(event: string, data?: LogInput): void;
  /** Logger that merges `bindings` into every entry (e.g. sessionId). */
  child(bindings: LogInput): Logger;
}

/**
 * Secret-looking keys. `token` only matches as a suffix (`token`, `accessToken`,
 * `auth_token`) so usage counters like `promptTokens` are not redacted.
 */
const SECRET_KEY_PATTERN =
  /(api[_-]?key|token$|password|passwd|secret|authorization|cookie|credential|private[_-]?key|session[_-]?key)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const MAX_STRING = 2000;

/**
 * Recursively redact secret-looking keys and token-looking string values, and
 * truncate very long strings. Defense-in-depth for logs, not a security boundary.
 */
export function redactValue(value: JsonValue, key?: string): JsonValue {
  if (key !== undefined && SECRET_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    let out = value;
    for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, "[REDACTED]");
    return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…[truncated]` : out;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v));
  if (value !== null && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k);
    return out;
  }
  return value;
}

/** Redact a flat field map (kept for Phase 0 API compatibility). */
export function redactSecrets(fields: Record<string, JsonValue>): Record<string, JsonValue> {
  return redactValue(fields) as Record<string, JsonValue>;
}

function redactEntry(entry: StructuredLog): StructuredLog {
  const out: StructuredLog = { ...entry };
  if (out.args !== undefined) out.args = redactValue(out.args);
  if (out.fields !== undefined) out.fields = redactSecrets(out.fields);
  if (out.error !== undefined) out.error = redactValue(out.error) as string;
  if (out.message !== undefined) out.message = redactValue(out.message) as string;
  return out;
}

export const stderrSink: LogSink = (entry) => {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
};

/** In-memory sink for tests. */
export function createMemorySink(): { sink: LogSink; entries: StructuredLog[] } {
  const entries: StructuredLog[] = [];
  return { sink: (e) => entries.push(e), entries };
}

export interface LoggerOptions {
  level?: LogLevel;
  sink?: LogSink;
  bindings?: LogInput;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const minLevel = LEVEL_ORDER[options.level ?? "info"];
  const sink = options.sink ?? stderrSink;
  const bindings = options.bindings ?? {};

  const log = (level: LogLevel, event: string, data: LogInput = {}) => {
    if (LEVEL_ORDER[level] < minLevel) return;
    sink(redactEntry({ timestamp: new Date().toISOString(), level, event, ...bindings, ...data }));
  };

  return {
    log,
    debug: (e, d) => log("debug", e, d),
    info: (e, d) => log("info", e, d),
    warn: (e, d) => log("warn", e, d),
    error: (e, d) => log("error", e, d),
    child: (more) => createLogger({ level: options.level, sink, bindings: { ...bindings, ...more } }),
  };
}

/** Logger that drops everything. */
export const silentLogger: Logger = createLogger({ sink: () => undefined });

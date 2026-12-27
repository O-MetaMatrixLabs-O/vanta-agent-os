/**
 * MCP server configuration loader (ADR-019 Stage M1, IDEA-006).
 *
 * Pure parsing, validation and safe file loading for the optional
 * VANTA_MCP_CONFIG file. This module never spawns processes, never connects to
 * MCP servers, never touches the tool registry, and never makes authorization
 * decisions. It is NOT wired into the CLI in Stage M1 (wiring is Stage M2).
 *
 * Semantics (MCP-D2):
 *  - VANTA_MCP_CONFIG unset  -> built-in default (the in-repo "vanta-time" server).
 *  - VANTA_MCP_CONFIG set but missing / unreadable / invalid -> McpConfigError.
 *    There is never a silent fallback to the built-in default.
 *
 * Trust model: the config is trusted local owner input. It is parsed with the
 * Stage 1 strict JSON parser (duplicate keys rejected), validated with a closed
 * key set at every level, and the file must be a regular file (no symlink),
 * owned by the current user, and not group- or world-writable (MCP-D11).
 *
 * Secrets: never inline. Secrets reach a child only by NAME through
 * "envPassthrough" (MCP-D7). Stage M1 is stricter than the ADR-019 section 4.2
 * draft table: a literal "env" map is rejected outright.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { CanonicalizationError, parseStrictJson, type CanonicalValue } from "../security/canonicalization.js";

// ---------------------------------------------------------------------------
// Shared limits (MCP-D2, MCP-D10). Discovery/output limits are exported for
// Stage M3; Stage M1 enforces the file-size cap and the server cap.
// ---------------------------------------------------------------------------

/** Maximum config file size in bytes (64 KiB). Exactly this size is accepted. */
export const MCP_CONFIG_MAX_BYTES = 65_536;
/** Maximum number of servers in one config. */
export const MCP_MAX_SERVERS = 8;
/** Maximum tools/list pages per server (Stage M3). */
export const MCP_MAX_LIST_PAGES = 16;
/** Maximum tools discovered per server (Stage M3). */
export const MCP_MAX_TOOLS_TOTAL = 256;
/** Maximum tool output size in bytes before truncation (Stage M3). */
export const MCP_MAX_TOOL_OUTPUT_BYTES = 65_536;

export const MCP_STARTUP_TIMEOUT_DEFAULT_MS = 10_000;
export const MCP_STARTUP_TIMEOUT_MIN_MS = 1_000;
export const MCP_STARTUP_TIMEOUT_MAX_MS = 60_000;
export const MCP_CALL_TIMEOUT_MIN_MS = 100;
export const MCP_CALL_TIMEOUT_MAX_MS = 600_000;

export const BUILTIN_TIME_SERVER_ID = "vanta-time";
export const BUILTIN_TIME_TOOL = "get_time";

export type McpConfigErrorCode =
  | "not_found"
  | "unreadable"
  | "not_regular_file"
  | "symlink"
  | "wrong_owner"
  | "writable_by_others"
  | "too_large"
  | "invalid_encoding"
  | "invalid_json"
  | "invalid_schema";

export class McpConfigError extends Error {
  constructor(
    readonly code: McpConfigErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "McpConfigError";
  }
}

export interface McpToolClassification {
  /** Locally assigned risk LEVEL 0-4. Never taken from the server. */
  readonly riskLevel: 0 | 1 | 2 | 3 | 4;
  /** Explicit local idempotency declaration. Default false; never inferred from risk. */
  readonly idempotent: boolean;
}

interface McpServerCommon {
  readonly id: string;
  readonly enabled: boolean;
  readonly required: boolean;
  readonly startupTimeoutMs: number;
  /** Optional per-server call timeout cap. Undefined = use the global tool timeout. */
  readonly callTimeoutMs?: number;
  /** Server-side tool name -> local classification. Unlisted tools stay unclassified (denied). */
  readonly tools: Readonly<Record<string, McpToolClassification>>;
}

export interface McpBuiltinServerConfig extends McpServerCommon {
  readonly kind: "builtin";
  readonly builtin: "vanta-time";
}

export interface McpStdioServerConfig extends McpServerCommon {
  readonly kind: "stdio";
  readonly transport: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  /** Resolved against the config file's directory when relative. */
  readonly cwd?: string;
  /** Names of parent env vars forwarded to the child. Never values. */
  readonly envPassthrough: readonly string[];
}

export type McpConfiguredServer = McpBuiltinServerConfig | McpStdioServerConfig;

export interface McpConfig {
  readonly version: 1;
  /** "builtin-default" when VANTA_MCP_CONFIG is unset; "file" otherwise. */
  readonly source: "builtin-default" | "file";
  /** Absolute path of the loaded file, or null for the built-in default. */
  readonly path: string | null;
  readonly servers: readonly McpConfiguredServer[];
}

// ---------------------------------------------------------------------------
// Schema constants
// ---------------------------------------------------------------------------

const TOP_KEYS = new Set(["version", "servers"]);
const BUILTIN_KEYS = new Set(["id", "builtin", "enabled", "required", "startupTimeoutMs", "callTimeoutMs", "tools"]);
const STDIO_KEYS = new Set([
  "id",
  "transport",
  "command",
  "args",
  "cwd",
  "envPassthrough",
  "startupTimeoutMs",
  "callTimeoutMs",
  "enabled",
  "required",
  "tools",
]);
const TOOL_KEYS = new Set(["riskLevel", "idempotent"]);

const SERVER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_TOOL_NAME_LENGTH = 128;

/** Env var names (or prefixes) that may never be forwarded to a child process. */
const DENIED_ENV_EXACT = new Set([
  "PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_REPL_EXTERNAL_MODULE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "BASH_ENV",
  "ENV",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "PROMPT_COMMAND",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
]);
const DENIED_ENV_PREFIXES = ["LD_", "DYLD_", "PYTHON", "VANTA_", "NODE_REPL_"];

export function isDeniedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return DENIED_ENV_EXACT.has(upper) || DENIED_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Obj = { readonly [key: string]: CanonicalValue };

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(path: string, detail: string): never {
  throw new McpConfigError("invalid_schema", "MCP config " + path + ": " + detail);
}

function checkKeys(obj: Obj, allowed: Set<string>, path: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) fail(path + "." + k, "unknown key");
  }
}

function optBool(v: CanonicalValue | undefined, def: boolean, path: string): boolean {
  if (v === undefined) return def;
  if (typeof v !== "boolean") fail(path, "must be a boolean");
  return v as boolean;
}

function optIntInRange(v: CanonicalValue | undefined, min: number, max: number, path: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) fail(path, "must be an integer");
  const n = v as number;
  if (n < min || n > max) fail(path, "must be between " + min + " and " + max);
  return n;
}

function parseTools(v: CanonicalValue | undefined, path: string): Record<string, McpToolClassification> {
  const out: Record<string, McpToolClassification> = Object.create(null) as Record<string, McpToolClassification>;
  if (v === undefined) return out;
  if (!isObj(v)) fail(path, "must be an object mapping tool names to classifications");
  for (const [name, entry] of Object.entries(v as Obj)) {
    const p = path + "[" + JSON.stringify(name) + "]";
    if (name.length === 0 || name.length > MAX_TOOL_NAME_LENGTH) fail(p, "tool name must be 1-" + MAX_TOOL_NAME_LENGTH + " characters");
    if (/[\u0000-\u001f\u007f]/.test(name)) fail(p, "tool name must not contain control characters");
    if (!isObj(entry)) fail(p, "must be an object");
    const e = entry as Obj;
    checkKeys(e, TOOL_KEYS, p);
    const risk = e.riskLevel;
    if (risk === undefined) fail(p + ".riskLevel", "is required");
    if (typeof risk !== "number" || !Number.isInteger(risk) || risk < 0 || risk > 4) {
      fail(p + ".riskLevel", "must be an integer from 0 to 4");
    }
    const idem = e.idempotent;
    if (idem !== undefined && typeof idem !== "boolean") fail(p + ".idempotent", "must be a boolean");
    out[name] = { riskLevel: risk as 0 | 1 | 2 | 3 | 4, idempotent: idem === true };
  }
  return out;
}

function parseServer(v: CanonicalValue, index: number, baseDir: string | null): McpConfiguredServer {
  const path = "servers[" + index + "]";
  if (!isObj(v)) fail(path, "must be an object");
  const s = v as Obj;
  const id = s.id;
  if (typeof id !== "string" || !SERVER_ID.test(id)) {
    fail(path + ".id", "must be a string matching ^[a-z0-9][a-z0-9_-]{0,31}$");
  }
  const enabled = optBool(s.enabled, true, path + ".enabled");
  const required = optBool(s.required, true, path + ".required");
  const startupTimeoutMs =
    optIntInRange(s.startupTimeoutMs, MCP_STARTUP_TIMEOUT_MIN_MS, MCP_STARTUP_TIMEOUT_MAX_MS, path + ".startupTimeoutMs") ??
    MCP_STARTUP_TIMEOUT_DEFAULT_MS;
  const callTimeoutMs = optIntInRange(s.callTimeoutMs, MCP_CALL_TIMEOUT_MIN_MS, MCP_CALL_TIMEOUT_MAX_MS, path + ".callTimeoutMs");
  const tools = parseTools(s.tools, path + ".tools");
  const common = {
    id: id as string,
    enabled,
    required,
    startupTimeoutMs,
    ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
    tools,
  };

  if (s.builtin !== undefined) {
    checkKeys(s, BUILTIN_KEYS, path);
    if (s.builtin !== BUILTIN_TIME_SERVER_ID) fail(path + ".builtin", 'must be "vanta-time"');
    return { ...common, kind: "builtin", builtin: "vanta-time" };
  }

  if (s.env !== undefined) {
    fail(path + ".env", 'literal "env" maps are not supported; forward secrets by name with "envPassthrough"');
  }
  checkKeys(s, STDIO_KEYS, path);
  if (s.transport !== undefined && s.transport !== "stdio") {
    fail(path + ".transport", 'only "stdio" is supported in config version 1');
  }
  const command = s.command;
  if (typeof command !== "string" || command.trim().length === 0) fail(path + ".command", "must be a non-empty string");
  if ((command as string).includes("\u0000")) fail(path + ".command", "must not contain NUL");

  const args: string[] = [];
  if (s.args !== undefined) {
    if (!Array.isArray(s.args)) fail(path + ".args", "must be an array of strings");
    (s.args as readonly CanonicalValue[]).forEach((a, i) => {
      if (typeof a !== "string") fail(path + ".args[" + i + "]", "must be a string");
      if ((a as string).includes("\u0000")) fail(path + ".args[" + i + "]", "must not contain NUL");
      args.push(a as string);
    });
  }

  let cwd: string | undefined;
  if (s.cwd !== undefined) {
    if (typeof s.cwd !== "string" || s.cwd.length === 0) fail(path + ".cwd", "must be a non-empty string");
    if ((s.cwd as string).includes("\u0000")) fail(path + ".cwd", "must not contain NUL");
    cwd = baseDir !== null && !isAbsolute(s.cwd as string) ? resolve(baseDir, s.cwd as string) : (s.cwd as string);
  }

  const envPassthrough: string[] = [];
  if (s.envPassthrough !== undefined) {
    if (!Array.isArray(s.envPassthrough)) fail(path + ".envPassthrough", "must be an array of env var names");
    (s.envPassthrough as readonly CanonicalValue[]).forEach((n, i) => {
      const p = path + ".envPassthrough[" + i + "]";
      if (typeof n !== "string" || !ENV_NAME.test(n)) fail(p, "must be an env var name");
      if (isDeniedEnvName(n as string)) fail(p, '"' + (n as string) + '" may not be forwarded to MCP servers');
      if (envPassthrough.includes(n as string)) fail(p, 'duplicate env var name "' + (n as string) + '"');
      envPassthrough.push(n as string);
    });
  }

  return {
    ...common,
    kind: "stdio",
    transport: "stdio",
    command: command as string,
    args,
    ...(cwd !== undefined ? { cwd } : {}),
    envPassthrough,
  };
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The built-in default used when VANTA_MCP_CONFIG is unset: the in-repo vanta-time server. */
export function builtinDefaultMcpConfig(): McpConfig {
  return deepFreeze<McpConfig>({
    version: 1,
    source: "builtin-default",
    path: null,
    servers: [
      {
        kind: "builtin",
        builtin: "vanta-time",
        id: BUILTIN_TIME_SERVER_ID,
        enabled: true,
        required: true,
        startupTimeoutMs: MCP_STARTUP_TIMEOUT_DEFAULT_MS,
        tools: { [BUILTIN_TIME_TOOL]: { riskLevel: 0, idempotent: true } },
      },
    ],
  });
}

/**
 * Validate parsed config text. 'baseDir' resolves relative 'cwd' values
 * (the config file's directory); null leaves them as written.
 */
export function parseMcpConfigText(text: string, opts: { path?: string | null; baseDir?: string | null } = {}): McpConfig {
  let parsed: CanonicalValue;
  try {
    parsed = parseStrictJson(text);
  } catch (err) {
    if (err instanceof CanonicalizationError) {
      throw new McpConfigError("invalid_json", "MCP config is not valid strict JSON (" + err.code + "): " + err.message);
    }
    throw err;
  }
  if (!isObj(parsed)) fail("$", "top level must be an object");
  const top = parsed as Obj;
  checkKeys(top, TOP_KEYS, "$");
  if (top.version !== 1) fail("$.version", "must be 1");
  const serversRaw = top.servers;
  if (!Array.isArray(serversRaw)) fail("$.servers", "must be an array");
  const list = serversRaw as readonly CanonicalValue[];
  if (list.length > MCP_MAX_SERVERS) fail("$.servers", "at most " + MCP_MAX_SERVERS + " servers are allowed (got " + list.length + ")");

  const baseDir = opts.baseDir ?? null;
  const servers = list.map((s, i) => parseServer(s, i, baseDir));

  const ids = new Set<string>();
  for (const s of servers) {
    if (ids.has(s.id)) fail("$.servers", 'duplicate server id "' + s.id + '"');
    ids.add(s.id);
  }

  // MCP-D5: bare tool names; a declared tool name on two enabled servers is a collision.
  const owner = new Map<string, string>();
  for (const s of servers) {
    if (!s.enabled) continue;
    for (const name of Object.keys(s.tools)) {
      const prev = owner.get(name);
      if (prev !== undefined) {
        fail("$.servers", 'tool name "' + name + '" is classified by both server "' + prev + '" and server "' + s.id + '" (collision)');
      }
      owner.set(name, s.id);
    }
  }

  return deepFreeze<McpConfig>({ version: 1, source: "file", path: opts.path ?? null, servers });
}

function readConfigFileSafely(path: string): string {
  let fd: number;
  try {
    // O_NOFOLLOW: refuse a symlinked config outright.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new McpConfigError("not_found", 'MCP config "' + path + '" does not exist');
    if (code === "ELOOP") throw new McpConfigError("symlink", 'MCP config "' + path + '" is a symlink; symlinks are refused');
    throw new McpConfigError("unreadable", 'MCP config "' + path + '" cannot be opened (' + (code ?? "unknown error") + ")");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new McpConfigError("not_regular_file", 'MCP config "' + path + '" is not a regular file');
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid) {
      throw new McpConfigError("wrong_owner", 'MCP config "' + path + '" is not owned by the current user');
    }
    if (process.platform !== "win32" && (st.mode & 0o022) !== 0) {
      throw new McpConfigError("writable_by_others", 'MCP config "' + path + '" is group- or world-writable');
    }
    if (st.size > MCP_CONFIG_MAX_BYTES) {
      throw new McpConfigError("too_large", 'MCP config "' + path + '" is ' + st.size + " bytes; the limit is " + MCP_CONFIG_MAX_BYTES);
    }
    // Read at most the cap + 1 byte so a file that grows after fstat is still bounded.
    const buf = Buffer.alloc(MCP_CONFIG_MAX_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > MCP_CONFIG_MAX_BYTES) {
        throw new McpConfigError("too_large", 'MCP config "' + path + '" exceeds the ' + MCP_CONFIG_MAX_BYTES + "-byte limit");
      }
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, total));
    } catch {
      throw new McpConfigError("invalid_encoding", 'MCP config "' + path + '" is not valid UTF-8');
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Load the MCP config from the environment. Unset VANTA_MCP_CONFIG returns the
 * built-in default. A set path that is missing or invalid throws McpConfigError.
 */
export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): McpConfig {
  const raw = env.VANTA_MCP_CONFIG;
  if (raw === undefined) return builtinDefaultMcpConfig();
  if (raw.trim() === "") throw new McpConfigError("not_found", "VANTA_MCP_CONFIG is set but empty");
  const path = isAbsolute(raw) ? raw : resolve(cwd, raw);
  const text = readConfigFileSafely(path);
  return parseMcpConfigText(text, { path, baseDir: dirname(path) });
}

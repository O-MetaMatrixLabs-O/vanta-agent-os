/**
 * vanta-jcs-v1: strict canonical JSON (Stage 1, ADR-017 §5).
 *
 * A strict SUBSET of RFC 8785 (JSON Canonicalization Scheme). Values are first
 * validated against the profile, then serialized per RFC 8785. Validation always
 * precedes serialization, so a lossy form (e.g. an integer ≥ 2^53) is never produced.
 *
 * Canonicalization provides integrity and binding, NOT authorization. Nothing here
 * grants, evaluates, or changes authority. Pure: no I/O, no crypto, no environment.
 * Errors are typed and fail closed (no partial output, no coercion, no fallback).
 *
 * Changing any rule here requires new domain tags (v2) and an ADR.
 */

export const CANONICAL_PROFILE = "vanta-jcs-v1" as const;

/** Limits from ADR-017 §5.2 (per argument set). */
export interface CanonicalLimits {
  /** Max container nesting depth (a top-level object/array is depth 1). */
  readonly maxDepth: number;
  /** Max total object members + array elements. */
  readonly maxMembers: number;
  /** Max canonical UTF-8 size in bytes. */
  readonly maxBytes: number;
}

export const CANONICAL_LIMITS: CanonicalLimits = Object.freeze({ maxDepth: 32, maxMembers: 1024, maxBytes: 65_536 });

export type CanonicalErrorCode =
  | "duplicate_key"
  | "lone_surrogate"
  | "non_finite"
  | "unsafe_number"
  | "non_json_type"
  | "cycle"
  | "sparse_array"
  | "depth_exceeded"
  | "too_many_members"
  | "size_exceeded"
  | "invalid_json";

export type CanonicalPath = ReadonlyArray<string | number>;

export class CanonicalizationError extends Error {
  constructor(
    readonly code: CanonicalErrorCode,
    readonly path: CanonicalPath,
    detail: string,
  ) {
    super(`${CANONICAL_PROFILE}: ${code} at ${formatPath(path)}: ${detail}`);
    this.name = "CanonicalizationError";
  }
}

declare const canonicalBrand: unique symbol;
/** Output of canonicalize() only. */
export type CanonicalJson = string & { readonly [canonicalBrand]: "CanonicalJson" };

/** A value inside the vanta-jcs-v1 profile. */
export type CanonicalValue = null | boolean | number | string | readonly CanonicalValue[] | { readonly [key: string]: CanonicalValue };

const SAFE_LIMIT = 2 ** 53; // |n| >= 2^53 is rejected (must be passed as a string)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function formatPath(path: CanonicalPath): string {
  return "$" + path.map((p) => (typeof p === "number" ? `[${p}]` : `.${JSON.stringify(p)}`)).join("");
}

function checkString(s: string, path: CanonicalPath): void {
  if (LONE_SURROGATE.test(s)) throw new CanonicalizationError("lone_surrogate", path, "unpaired UTF-16 surrogate");
}

function checkNumber(n: number, path: CanonicalPath): void {
  if (!Number.isFinite(n)) throw new CanonicalizationError("non_finite", path, String(n));
  if (Math.abs(n) >= SAFE_LIMIT) throw new CanonicalizationError("unsafe_number", path, "magnitude >= 2^53; pass as a string");
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate that `value` is inside the profile. Throws CanonicalizationError on the
 * first violation. Does not serialize (except that the size limit is checked by canonicalize).
 */
export function validateCanonical(value: unknown, limits: CanonicalLimits = CANONICAL_LIMITS): asserts value is CanonicalValue {
  let members = 0;
  const stack = new Set<object>();
  const walk = (v: unknown, path: (string | number)[], depth: number): void => {
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "number") return checkNumber(v, path);
    if (typeof v === "string") return checkString(v, path);
    if (typeof v !== "object") throw new CanonicalizationError("non_json_type", path, typeof v);
    if (stack.has(v)) throw new CanonicalizationError("cycle", path, "cyclic structure");
    if (depth + 1 > limits.maxDepth) throw new CanonicalizationError("depth_exceeded", path, `depth > ${limits.maxDepth}`);
    if (Object.getOwnPropertySymbols(v).length > 0) throw new CanonicalizationError("non_json_type", path, "symbol keys");
    stack.add(v);
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype) throw new CanonicalizationError("non_json_type", path, "array subclass");
      for (let i = 0; i < v.length; i++) {
        if (!(i in v)) throw new CanonicalizationError("sparse_array", [...path, i], "array hole");
        if (++members > limits.maxMembers) throw new CanonicalizationError("too_many_members", path, `> ${limits.maxMembers}`);
        walk(v[i], [...path, i], depth + 1);
      }
    } else {
      if (!isPlainObject(v)) throw new CanonicalizationError("non_json_type", path, (v as object).constructor?.name ?? "non-plain object");
      const names = Object.getOwnPropertyNames(v);
      for (const k of names) {
        const d = Object.getOwnPropertyDescriptor(v, k)!;
        if (!d.enumerable || d.get !== undefined || d.set !== undefined) {
          throw new CanonicalizationError("non_json_type", [...path, k], "accessor or non-enumerable property");
        }
        checkString(k, [...path, k]);
        if (++members > limits.maxMembers) throw new CanonicalizationError("too_many_members", path, `> ${limits.maxMembers}`);
        if (d.value === undefined) throw new CanonicalizationError("non_json_type", [...path, k], "undefined");
        walk(d.value, [...path, k], depth + 1);
      }
    }
    stack.delete(v);
  };
  walk(value, [], 0);
}

/** RFC 8785 §3.2.2.2 string serialization. */
function serializeString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c < 0x20) {
      if (c === 0x08) out += "\\b";
      else if (c === 0x09) out += "\\t";
      else if (c === 0x0a) out += "\\n";
      else if (c === 0x0c) out += "\\f";
      else if (c === 0x0d) out += "\\r";
      else out += "\\u" + c.toString(16).padStart(4, "0");
    } else out += s[i];
  }
  return out + '"';
}

function serialize(v: CanonicalValue): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  // ECMAScript Number#toString == RFC 8785 §3.2.2.3; String(-0) === "0".
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return serializeString(v);
  if (Array.isArray(v)) return "[" + (v as readonly CanonicalValue[]).map(serialize).join(",") + "]";
  const o = v as { readonly [key: string]: CanonicalValue };
  // Default sort compares UTF-16 code units (RFC 8785 §3.2.3).
  return "{" + Object.keys(o).sort().map((k) => serializeString(k) + ":" + serialize(o[k] as CanonicalValue)).join(",") + "}";
}

const encoder = new TextEncoder();

/** Validate (strict) then serialize. The hashed bytes are UTF-8 of the result. */
export function canonicalize(value: unknown, limits: CanonicalLimits = CANONICAL_LIMITS): CanonicalJson {
  validateCanonical(value, limits);
  const out = serialize(value);
  const bytes = encoder.encode(out).length;
  if (bytes > limits.maxBytes) throw new CanonicalizationError("size_exceeded", [], `${bytes} > ${limits.maxBytes} bytes`);
  return out as CanonicalJson;
}

/**
 * Strict RFC 8259 parser for JSON TEXT inputs. Unlike JSON.parse it rejects
 * duplicate keys, lone surrogates, numbers outside the profile, and trailing data,
 * and enforces the depth limit while parsing. Objects have a null prototype, so a
 * "__proto__" key is ordinary data. (Stage 1: provided, not yet wired into task loading.)
 */
export function parseStrictJson(text: string, limits: CanonicalLimits = CANONICAL_LIMITS): CanonicalValue {
  let i = 0;
  const fail = (code: CanonicalErrorCode, path: CanonicalPath, detail: string): never => {
    throw new CanonicalizationError(code, path, `${detail} (offset ${i})`);
  };
  const ws = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const parseString = (path: CanonicalPath): string => {
    i++; // opening quote
    let out = "";
    for (;;) {
      if (i >= text.length) fail("invalid_json", path, "unterminated string");
      const c = text[i]!;
      const code = text.charCodeAt(i);
      if (c === '"') {
        i++;
        break;
      }
      if (code < 0x20) fail("invalid_json", path, "unescaped control character");
      if (c === "\\") {
        const e = text[i + 1];
        const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e !== undefined && e in simple) {
          out += simple[e];
          i += 2;
        } else if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid_json", path, "bad \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else fail("invalid_json", path, "bad escape");
      } else {
        out += c;
        i++;
      }
    }
    checkString(out, path);
    return out;
  };
  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const parseValue = (path: (string | number)[], depth: number): CanonicalValue => {
    ws();
    const c = text[i];
    if (c === "{" || c === "[") {
      if (depth + 1 > limits.maxDepth) fail("depth_exceeded", path, `depth > ${limits.maxDepth}`);
      i++;
      ws();
      if (c === "[") {
        const arr: CanonicalValue[] = [];
        if (text[i] === "]") {
          i++;
          return arr;
        }
        for (;;) {
          arr.push(parseValue([...path, arr.length], depth + 1));
          ws();
          if (text[i] === ",") i++;
          else if (text[i] === "]") {
            i++;
            return arr;
          } else fail("invalid_json", path, "expected , or ]");
        }
      }
      const obj = Object.create(null) as Record<string, CanonicalValue>;
      if (text[i] === "}") {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("invalid_json", path, "expected string key");
        const key = parseString(path);
        if (Object.prototype.hasOwnProperty.call(obj, key)) fail("duplicate_key", [...path, key], "duplicate object key");
        ws();
        if (text[i] !== ":") fail("invalid_json", path, "expected :");
        i++;
        obj[key] = parseValue([...path, key], depth + 1);
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "}") {
          i++;
          return obj;
        } else fail("invalid_json", path, "expected , or }");
      }
    }
    if (c === '"') return parseString(path);
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (!m) return fail("invalid_json", path, "unexpected token");
    i += m[0].length;
    const n = Number(m[0]);
    checkNumber(n, path);
    return n;
  };
  const v = parseValue([], 0);
  ws();
  if (i !== text.length) fail("invalid_json", [], "trailing data");
  validateCanonical(v, limits);
  return v;
}

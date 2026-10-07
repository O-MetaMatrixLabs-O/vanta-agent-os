/** Stage 1: vanta-jcs-v1 canonicalization (C-1…C-23). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import canonicalizeRef from "canonicalize"; // dev-only reference (differential tests)
import { describe, expect, it } from "vitest";
import {
  CANONICAL_LIMITS,
  CanonicalizationError,
  canonicalize,
  parseStrictJson,
  validateCanonical,
  type CanonicalErrorCode,
} from "../../src/security/canonicalization.js";

const fixture = JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "rfc8785-vectors.json"), "utf8")) as {
  numbers: { bits: string; expected: string | null }[];
  objects: { name: string; input: string; expected: string | null }[];
};

function code(fn: () => unknown): CanonicalErrorCode | "no-error" {
  try {
    fn();
    return "no-error";
  } catch (e) {
    if (e instanceof CanonicalizationError) return e.code;
    throw e;
  }
}

/** Seeded deterministic PRNG (mulberry32); no external property-testing dependency. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genString(r: () => number): string {
  const pool = ["a", "Z", "0", " ", '"', "\\", "\n", "\u0000", "\u001f", "\u007f", "é", "e\u0301", "€", "\u2028", "😀", "\ufb33", "\u0080"];
  let s = "";
  const n = Math.floor(r() * 6);
  for (let i = 0; i < n; i++) s += pool[Math.floor(r() * pool.length)];
  return s;
}

function genValue(r: () => number, depth = 0): unknown {
  const k = Math.floor(r() * (depth > 3 ? 5 : 7));
  switch (k) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor((r() - 0.5) * 2 ** 40);
    case 3: return (r() - 0.5) * 10 ** Math.floor(r() * 20 - 10);
    case 4: return genString(r);
    case 5: return Array.from({ length: Math.floor(r() * 4) }, () => genValue(r, depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      for (let i = Math.floor(r() * 4); i > 0; i--) o[genString(r)] = genValue(r, depth + 1);
      return o;
    }
  }
}

/** Semantic equality for canonical values (-0 == 0). */
function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    return ka.join("\u0000") === kb.join("\u0000") && ka.every((k) => sameValue((a as never)[k], (b as never)[k]));
  }
  return a === b;
}

function shuffleKeys(v: unknown, r: () => number): unknown {
  if (Array.isArray(v)) return v.map((x) => shuffleKeys(x, r));
  if (v && typeof v === "object") {
    const keys = Object.keys(v).sort(() => r() - 0.5);
    const o: Record<string, unknown> = {};
    for (const k of keys) o[k] = shuffleKeys((v as Record<string, unknown>)[k], r);
    return o;
  }
  return v;
}

describe("vanta-jcs-v1 objects, keys, duplicates", () => {
  it("C-1 reordered keys (incl. nested) → identical output", () => {
    expect(canonicalize({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(canonicalize({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it("C-2 keys sorted by UTF-16 code units (RFC 8785 §3.2.3 example)", () => {
    const v = fixture.objects.find((o) => o.name === "rfc8785-3.2.3-sorting")!;
    expect(canonicalize(parseStrictJson(v.input))).toBe(v.expected);
    // Code-unit order, not code-point/locale order: U+1F600 (as \ud83d) sorts before U+FB33.
    expect(Object.keys(JSON.parse(canonicalize({ "\ufb33": 1, "😀": 2 })))).toEqual(["😀", "\ufb33"]);
  });

  it("C-3 duplicate keys in JSON text are rejected with a path", () => {
    expect(code(() => parseStrictJson('{"a":1,"a":2}'))).toBe("duplicate_key");
    try {
      parseStrictJson('{"x":{"k":1,"k":1}}');
    } catch (e) {
      expect((e as CanonicalizationError).path).toEqual(["x", "k"]);
    }
  });

  it("C-4 nested duplicates rejected; __proto__ is an ordinary data key", () => {
    expect(code(() => parseStrictJson('[{"a":[{"b":1,"b":2}]}]'))).toBe("duplicate_key");
    const v = parseStrictJson('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
    expect(Object.keys(v).sort()).toEqual(["__proto__", "a"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(canonicalize(v)).toBe('{"__proto__":{"polluted":true},"a":1}');
  });
});

describe("vanta-jcs-v1 strings and Unicode", () => {
  it("C-5 escapes only \", \\ and controls; others literal; escape style does not matter", () => {
    expect(canonicalize('tab\tq"\\\u001f\u2028€\b\f\n\r\u0000')).toBe('"tab\\tq\\"\\\\\\u001f\u2028€\\b\\f\\n\\r\\u0000"');
    expect(canonicalize(parseStrictJson('"\\u0041\\/"'))).toBe(canonicalize("A/"));
    const v = fixture.objects.find((o) => o.name === "rfc8785-3.2.2-without-1e30")!;
    expect(canonicalize(parseStrictJson(v.input))).toBe(v.expected);
  });

  it("C-6 no Unicode normalization: NFC ≠ NFD", () => {
    const nfc = "caf\u00e9", nfd = "cafe\u0301";
    expect(nfc.normalize("NFC")).toBe(nfd.normalize("NFC"));
    expect(canonicalize(nfc)).not.toBe(canonicalize(nfd));
  });

  it("C-7 lone high / lone low / reversed pair rejected; valid pair accepted (values, keys, and text)", () => {
    for (const s of ["\ud800", "x\udc00", "\udc00\ud800", "\ud83d"]) {
      expect(code(() => canonicalize(s))).toBe("lone_surrogate");
      expect(code(() => canonicalize({ [s]: 1 }))).toBe("lone_surrogate");
    }
    expect(code(() => parseStrictJson('"\\ud800"'))).toBe("lone_surrogate");
    expect(canonicalize("\ud83d\ude00")).toBe('"😀"');
    expect(parseStrictJson('"\\ud83d\\ude00"')).toBe("😀");
  });
});

describe("vanta-jcs-v1 arrays, literals, numbers", () => {
  it("C-8 arrays: order significant; sparse rejected; empty ok", () => {
    expect(canonicalize([1, 2])).not.toBe(canonicalize([2, 1]));
    // eslint-disable-next-line no-sparse-arrays
    expect(code(() => canonicalize([1, , 3]))).toBe("sparse_array");
    expect(canonicalize([])).toBe("[]");
  });

  it("C-9 booleans, null, empty object", () => {
    expect(canonicalize([true, false, null, {}])).toBe("[true,false,null,{}]");
  });

  it("C-10 1, 1.0, 1e0 → 1", () => {
    for (const t of ["1", "1.0", "1e0", "10e-1"]) expect(canonicalize(parseStrictJson(t))).toBe("1");
  });

  it("C-11 floats and RFC 8785 Appendix B number vectors (profile-filtered)", () => {
    const dv = new DataView(new ArrayBuffer(8));
    let checked = 0;
    for (const { bits, expected } of fixture.numbers) {
      dv.setBigUint64(0, BigInt("0x" + bits));
      const n = dv.getFloat64(0);
      if (expected === null) expect(code(() => canonicalize(n)), bits).toBe("unsafe_number");
      else expect(canonicalize(n), bits).toBe(expected);
      checked++;
    }
    expect(checked).toBe(25);
    expect(canonicalize(0.1 + 0.2)).toBe("0.30000000000000004");
    expect(canonicalize(1e-7)).toBe("1e-7");
    expect(canonicalize(5e-324)).toBe("5e-324");
  });

  it("C-12 -0 → 0", () => {
    expect(canonicalize(-0)).toBe("0");
    expect(canonicalize(parseStrictJson("-0"))).toBe("0");
    expect(canonicalize({ a: -0 })).toBe(canonicalize({ a: 0 }));
  });

  it("C-13 NaN and ±Infinity rejected", () => {
    for (const n of [NaN, Infinity, -Infinity]) expect(code(() => canonicalize(n))).toBe("non_finite");
  });

  it("C-14 |n| ≥ 2^53 rejected (incl. 2^60 and 1e21); 2^53−1 accepted; checked in text too", () => {
    for (const n of [2 ** 53, -(2 ** 53), 2 ** 60, 1e21, 1.7976931348623157e308]) expect(code(() => canonicalize(n)), String(n)).toBe("unsafe_number");
    expect(canonicalize(2 ** 53 - 1)).toBe("9007199254740991");
    expect(canonicalize(-(2 ** 53 - 1))).toBe("-9007199254740991");
    expect(code(() => parseStrictJson("1152921504606846976"))).toBe("unsafe_number");
    expect(code(() => parseStrictJson("1E30"))).toBe("unsafe_number");
  });

  it("C-15 missing key vs explicit null are distinct", () => {
    expect(canonicalize({ a: 1 })).toBe('{"a":1}');
    expect(canonicalize({ a: 1, b: null })).toBe('{"a":1,"b":null}');
  });
});

describe("vanta-jcs-v1 rejection of non-JSON values and limits", () => {
  it("C-16 non-JSON values rejected", () => {
    class K { x = 1; }
    const withGetter = Object.defineProperty({}, "g", { get: () => 1, enumerable: true });
    const bad: unknown[] = [
      undefined, { a: undefined }, () => 1, Symbol("s"), 10n, new Date(0), /x/, new Map(), new Set(),
      Buffer.from("x"), new Uint8Array(1), new ArrayBuffer(1), new K(), new Number(1), new String("s"), withGetter, { [Symbol("k")]: 1 },
    ];
    for (const v of bad) expect(code(() => canonicalize(v)), String(v)).toBe("non_json_type");
  });

  it("C-17 cycles rejected", () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(code(() => canonicalize(a))).toBe("cycle");
    const arr: unknown[] = [];
    arr.push(arr);
    expect(code(() => canonicalize(arr))).toBe("cycle");
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}'); // DAG is fine
  });

  it("C-18 limits: depth 32 ok/33 rejected; 1024 members ok/1025 rejected; 64 KiB boundary", () => {
    const nest = (d: number): unknown => (d === 0 ? 0 : [nest(d - 1)]);
    expect(code(() => canonicalize(nest(32)))).toBe("no-error");
    expect(code(() => canonicalize(nest(33)))).toBe("depth_exceeded");
    expect(code(() => parseStrictJson("[".repeat(33) + "]".repeat(33)))).toBe("depth_exceeded");
    expect(code(() => canonicalize(Array(1024).fill(0)))).toBe("no-error");
    expect(code(() => canonicalize(Array(1025).fill(0)))).toBe("too_many_members");
    expect(code(() => canonicalize("x".repeat(CANONICAL_LIMITS.maxBytes - 2)))).toBe("no-error");
    expect(code(() => canonicalize("x".repeat(CANONICAL_LIMITS.maxBytes - 1)))).toBe("size_exceeded");
    expect(code(() => canonicalize("€".repeat(21_845)))).toBe("size_exceeded"); // UTF-8 bytes, not code units
  });

  it("C-19 determinism: same value 1000× → identical output", () => {
    const v = genValue(prng(7));
    const first = canonicalize(v);
    for (let i = 0; i < 1000; i++) expect(canonicalize(v)).toBe(first);
  });

  it("C-20 properties (seeded): permutation invariance, round-trip stability, distinct values → distinct output", () => {
    const r = prng(20261007);
    const seen = new Map<string, unknown>();
    for (let i = 0; i < 2000; i++) {
      const v = genValue(r);
      const c = canonicalize(v);
      expect(canonicalize(shuffleKeys(v, r))).toBe(c);
      expect(canonicalize(parseStrictJson(c))).toBe(c);
      const prev = seen.get(c);
      if (prev !== undefined) expect(sameValue(prev, v)).toBe(true);
      else seen.set(c, v);
    }
    expect(seen.size).toBeGreaterThan(500);
  });

  it("C-21 differential: equals pinned canonicalize@5.1.0 on profile-valid values", () => {
    const r = prng(42);
    for (let i = 0; i < 2000; i++) {
      const v = genValue(r);
      expect(canonicalize(v)).toBe(canonicalizeRef(v));
    }
  });

  it("C-22 differential guard: Vanta rejects 2^60 although the reference serializes it lossily", () => {
    expect(canonicalizeRef(2 ** 60)).toBe("1152921504606847000");
    expect(code(() => canonicalize(2 ** 60))).toBe("unsafe_number");
  });

  it("C-23 errors are typed (code + path), fail closed, no partial output; trailing data rejected", () => {
    try {
      canonicalize({ ok: 1, bad: { deep: [1, NaN] } });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CanonicalizationError);
      expect((e as CanonicalizationError).code).toBe("non_finite");
      expect((e as CanonicalizationError).path).toEqual(["bad", "deep", 1]);
    }
    expect(code(() => parseStrictJson('{"a":1} x'))).toBe("invalid_json");
    expect(code(() => parseStrictJson("{'a':1}"))).toBe("invalid_json");
    expect(code(() => parseStrictJson("01"))).toBe("invalid_json");
    expect(code(() => validateCanonical(new Date()))).toBe("non_json_type");
    const v = fixture.objects.find((o) => o.name === "rfc8785-3.2.2-with-1e30-rejected")!;
    expect(code(() => parseStrictJson(v.input))).toBe("unsafe_number");
  });
});

/**
 * Architecture guardrails (owner constraints 1 & 3):
 *  - core/, tools/, mcp/ never import a concrete model provider (e.g. Ollama)
 *  - the Permission Engine imports nothing but core primitives
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

function imports(file: string): string[] {
  const src = readFileSync(file, "utf8");
  return [...src.matchAll(/(?:import|export)[^'"]*from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
}

describe("architecture boundaries", () => {
  it("core/, tools/, mcp/, memory/, observability/, config/ do not depend on concrete providers", () => {
    const guarded = ["core", "tools", "mcp", "memory", "observability", "config"].flatMap((d) => files(join(SRC, d)));
    const offenders = guarded.flatMap((f) =>
      imports(f)
        .filter((i) => /providers\/|ollama/i.test(i))
        .map((i) => `${relative(SRC, f)} -> ${i}`),
    );
    expect(offenders).toEqual([]);
  });

  it("only composition roots (cli.ts, index.ts) reference the Ollama provider", () => {
    const users = files(SRC)
      .filter((f) => imports(f).some((i) => /providers\/ollama/.test(i)))
      .map((f) => relative(SRC, f))
      .sort();
    expect(users).toEqual(["cli.ts", "index.ts"]);
  });

  it("Permission Engine imports only core primitives (no model/, mcp/, providers, executors)", () => {
    const deps = imports(join(SRC, "tools", "permissions.ts"));
    expect(deps.every((d) => d === "../core/types.js" || d === "../core/task.js")).toBe(true);
  });

  it("runtime depends on the ModelProvider interface, not an implementation", () => {
    const deps = imports(join(SRC, "core", "runtime.ts"));
    expect(deps).toContain("../model/types.js");
    expect(deps.some((d) => d.includes("providers"))).toBe(false);
  });
});

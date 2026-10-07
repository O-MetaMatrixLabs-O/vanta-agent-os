/**
 * Architecture guardrails (owner constraints 1 & 3):
 *  - core/, tools/, mcp/ never import a concrete model provider (e.g. Ollama)
 *  - the Permission Engine imports nothing but core primitives
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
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

  it("T19 tasks/ never imports mcp/, model providers/ollama, or Permission Engine values", () => {
    for (const f of files(join(SRC, "tasks"))) {
      const src = readFileSync(f, "utf8");
      for (const i of imports(f)) {
        expect(i, `${relative(SRC, f)} -> ${i}`).not.toMatch(/mcp\/|providers\/|ollama|@modelcontextprotocol/i);
      }
      // permissions may only be type-imported (never constructed or called directly)
      const valueImports = [...src.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      expect(valueImports.filter((i) => /permissions/.test(i))).toEqual([]);
    }
  });

  it("T19 tasks/ cannot construct an allow decision; tools run only via the orchestrator", () => {
    for (const f of files(join(SRC, "tasks"))) {
      const src = readFileSync(f, "utf8");
      expect(src).not.toMatch(/kind\s*:\s*["']allow["']/);
      expect(src).not.toMatch(/PolicyPermissionEngine|\.evaluate\(|\.execute\(|callTool/);
    }
  });

  // ---------------------------------------------------------------------------
  // Stage 0 (P4): single construction path for security state.
  // ---------------------------------------------------------------------------
  const SETUP = join(SRC, "security", "setup.ts");
  const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("S0-1 only src/security/setup.ts constructs a Permission Engine or the orchestrator", () => {
    const offenders: string[] = [];
    for (const f of files(SRC)) {
      if (f === SETUP) continue;
      const src = stripComments(readFileSync(f, "utf8"));
      if (/new\s+\w*PermissionEngine\s*\(/.test(src)) offenders.push(`${relative(SRC, f)}: new *PermissionEngine`);
      if (/new\s+DefaultToolOrchestrator\s*\(/.test(src)) offenders.push(`${relative(SRC, f)}: new DefaultToolOrchestrator`);
      if (f !== join(SRC, "tools", "permissions.ts") && /implements\s+PermissionEngine\b/.test(src)) {
        offenders.push(`${relative(SRC, f)}: implements PermissionEngine`);
      }
    }
    expect(offenders).toEqual([]);
    expect(readFileSync(SETUP, "utf8")).toMatch(/new\s+PolicyPermissionEngine\s*\(/);
  });

  it("S0-1b production code uses createSecuritySetup, never the unsealed createSecurityCore", () => {
    const users = files(SRC)
      .filter((f) => f !== SETUP && f !== join(SRC, "index.ts"))
      .filter((f) => /createSecurityCore/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(users).toEqual([]);
  });

  it("S0-2 CLI composition roots build security only via the factory; displayed autonomy comes from the snapshot", () => {
    const cli = readFileSync(join(SRC, "cli.ts"), "utf8");
    const valueImports = [...cli.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
    expect(valueImports).toContain("./security/setup.js");
    expect(valueImports.filter((i) => /tools\/(permissions|orchestrator|registry)/.test(i))).toEqual([]);
    expect(cli.match(/createSecuritySetup\(/g)?.length).toBe(2); // chat turn + task CLI
    expect(cli.match(/createPolicySnapshot\(config\)/g)?.length).toBe(2);
    expect(cli).not.toMatch(/config\.autonomyLevel/);
    expect(cli).toMatch(/taskMain\(argv, build, policy\)/);
    const cliTask = readFileSync(join(SRC, "cli-task.ts"), "utf8");
    expect(cliTask).not.toMatch(/new\s+\w*(PermissionEngine|Orchestrator|ToolRegistry)\s*\(/);
  });

  it("S0-3b the factory and snapshot never decide: no evaluate calls, no decision literals", () => {
    for (const f of [SETUP, join(SRC, "security", "policy-snapshot.ts")]) {
      const src = stripComments(readFileSync(f, "utf8"));
      expect(src, relative(SRC, f)).not.toMatch(/\.evaluate(Sync)?\s*\(/);
      expect(src, relative(SRC, f)).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    }
  });

  it("S0-4 security/ depends on no CLI, tasks/, model providers, or approvals; Permission Engine never imports security/", () => {
    for (const f of files(join(SRC, "security"))) {
      for (const i of imports(f)) expect(i, `${relative(SRC, f)} -> ${i}`).not.toMatch(/(^|\/)cli(-task)?\.js$|tasks\/|providers\/|ollama|approval/i);
    }
    expect(imports(join(SRC, "tools", "permissions.ts")).some((i) => /security/.test(i))).toBe(false);
  });

  it("S0-4b no import cycles in src/", () => {
    const graph = new Map<string, string[]>();
    for (const f of files(SRC)) {
      graph.set(
        f,
        imports(f).filter((i) => i.startsWith(".")).map((i) => join(dirname(f), i).replace(/\.js$/, ".ts")),
      );
    }
    const state = new Map<string, 1 | 2>();
    const cycles: string[] = [];
    const visit = (n: string, path: string[]) => {
      state.set(n, 1);
      for (const m of graph.get(n) ?? []) {
        if (state.get(m) === 1) cycles.push([...path, n, m].map((p) => relative(SRC, p)).join(" -> "));
        else if (!state.has(m)) visit(m, [...path, n]);
      }
      state.set(n, 2);
    };
    for (const n of graph.keys()) if (!state.has(n)) visit(n, []);
    expect(cycles).toEqual([]);
  });

  it("S0-5 tasks/ only type-imports from tools/ and never imports security/", () => {
    for (const f of files(join(SRC, "tasks"))) {
      const src = readFileSync(f, "utf8");
      const valueImports = [...src.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      expect(valueImports.filter((i) => /tools\//.test(i)), relative(SRC, f)).toEqual([]);
      expect(imports(f).filter((i) => /security\//.test(i)), relative(SRC, f)).toEqual([]);
    }
  });

  it("S0-13 the Permission Engine never references idempotency (ADR-014 A4/D6: metadata, not authorization)", () => {
    expect(readFileSync(join(SRC, "tools", "permissions.ts"), "utf8")).not.toMatch(/idempot/i);
  });
});

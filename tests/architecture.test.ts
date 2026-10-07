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

  it("S0-4 security/ depends on no CLI, tasks/, model providers, or an independent approvals/ module; Permission Engine never imports security/", () => {
    // Stage 1 refinement: approval *types* live in security/approval-types.ts (the single home);
    // an independent src/approvals/ authority remains banned (see S0-4c).
    for (const f of files(join(SRC, "security"))) {
      for (const i of imports(f)) expect(i, `${relative(SRC, f)} -> ${i}`).not.toMatch(/(^|\/)cli(-task)?\.js$|tasks\/|providers\/|ollama|(^|\/)approvals\//i);
    }
    expect(imports(join(SRC, "tools", "permissions.ts")).some((i) => /security/.test(i))).toBe(false);
  });

  it("S0-4c no independent approvals module, second Permission Engine, or approval gateway exists", () => {
    const all = files(SRC).map((f) => relative(SRC, f).split("\\").join("/"));
    expect(all.filter((f) => /(^|\/)approvals?\//i.test(f))).toEqual([]);
    expect(all.filter((f) => /gateway|authority/i.test(f))).toEqual([]);
    const engines = files(SRC).filter((f) => /class\s+\w*PermissionEngine\b|implements\s+PermissionEngine\b/.test(readFileSync(f, "utf8")));
    expect(engines.map((f) => relative(SRC, f))).toEqual([join("tools", "permissions.ts")]);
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

describe("Stage 1 architecture (scoped approvals data model)", () => {
  const NEW = ["canonicalization", "hashing", "policy-fingerprint", "approval-types"].map((n) => join(SRC, "security", `${n}.ts`));
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("A-1 no production code imports the canonicalize package; it is an exact-pinned devDependency only", () => {
    for (const f of files(SRC)) for (const i of imports(f)) expect(i, relative(SRC, f)).not.toMatch(/^canonicalize(\/|$)/);
    // Also catch side-effect imports, require() and dynamic import() of the package.
    for (const f of files(SRC)) expect(readFileSync(f, "utf8"), relative(SRC, f)).not.toMatch(/(from|import|require)\s*\(?\s*["']canonicalize(\/[^"']*)?["']/);
    const pkg = JSON.parse(readFileSync(join(SRC, "..", "package.json"), "utf8"));
    expect(pkg.dependencies?.canonicalize).toBeUndefined();
    expect(pkg.devDependencies?.canonicalize).toBe("5.1.0");
  });

  it("A-2 new modules never evaluate, invoke, execute, decide, grant, or construct security cores", () => {
    for (const f of NEW) {
      const src = strip(readFileSync(f, "utf8"));
      expect(src, relative(SRC, f)).not.toMatch(/\.(evaluate|invoke|execute|dispatch|resume|consume)\s*\(|new\s+(\w*PermissionEngine|\w*Orchestrator|\w*ToolRegistry)\b|createSecurity(Setup|Core)|decision\s*:|["'](allow|deny|ask|allow_with_approval)["']|allow_with_approval|autonomyLevel\s*=/);
    }
  });

  it("A-3 new modules import only node:crypto (not in canonicalization), security/ siblings, and (type-only) tool/core types", () => {
    for (const f of NEW) {
      const src = readFileSync(f, "utf8");
      for (const i of imports(f)) expect(i, relative(SRC, f)).toMatch(/^node:crypto$|^\.\/[a-z-]+\.js$|^\.\.\/tools\/registry\.js$|^\.\.\/core\/types\.js$/);
      const value = [...src.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      expect(value.filter((i) => i.startsWith("../")), relative(SRC, f)).toEqual([]);
      for (const i of imports(f)) expect(i, relative(SRC, f)).not.toMatch(/tasks\/|(^|\/)cli|mcp\/|model\/|tools\/(orchestrator|permissions)/);
    }
  });

  it("A-4 nothing outside security/ imports the Stage 1 modules (no wiring yet)", () => {
    for (const f of files(SRC).filter((f) => !f.startsWith(join(SRC, "security")))) {
      for (const i of imports(f)) expect(i, relative(SRC, f)).not.toMatch(/(canonicalization|hashing|policy-fingerprint|approval-types)\.js$/);
    }
    for (const f of files(join(SRC, "security")).filter((f) => !NEW.includes(f))) {
      for (const i of imports(f)) expect(i, relative(SRC, f)).not.toMatch(/(canonicalization|hashing|policy-fingerprint|approval-types)\.js$/);
    }
  });

  it("A-5 Stage 0 construction remains centralized (S0 suite above still applies unchanged)", () => {
    const constructors = files(SRC).filter((f) => /new\s+\w*PermissionEngine\s*\(/.test(strip(readFileSync(f, "utf8"))));
    expect(constructors.map((f) => relative(SRC, f))).toEqual([join("security", "setup.ts")]);
  });

  it("A-6 canonicalization has no crypto dependency", () => {
    expect(imports(join(SRC, "security", "canonicalization.ts")).filter((i) => /crypto/.test(i))).toEqual([]);
  });
});

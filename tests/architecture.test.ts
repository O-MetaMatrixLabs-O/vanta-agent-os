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
  const fromImports = [...src.matchAll(/(?:import|export)[^'"]*from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
  const sideEffect = [...src.matchAll(/^\s*import\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
  const dynamic = [...src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!);
  return [...fromImports, ...sideEffect, ...dynamic];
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
    expect(cli).toMatch(/taskMain\(argv, build, policy(?:, config\.loopLimits)?\)/);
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

  it("S0-5 tasks/ only type-imports from tools/; only tasks/types.ts may import security/approval-types.js (S3-D2)", () => {
    for (const f of files(join(SRC, "tasks"))) {
      const src = readFileSync(f, "utf8");
      const valueImports = [...src.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      expect(valueImports.filter((i) => /tools\//.test(i)), relative(SRC, f)).toEqual([]);
      const secImports = imports(f).filter((i) => /security\//.test(i));
      if (f === join(SRC, "tasks", "types.ts")) {
        expect(secImports, relative(SRC, f)).toEqual(["../security/approval-types.js"]);
      } else {
        expect(secImports, relative(SRC, f)).toEqual([]);
      }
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

  it("A-4 Stage 1/2/5 modules are consumed only by approval-context.ts, audit.ts, tasks/types.ts (approval-types), cli.ts, and cli-task.ts (S3-D2, S5-D2)", () => {
    const CTX = join(SRC, "security", "approval-context.ts");
    const AUDIT = join(SRC, "security", "audit.ts");
    const allowedOutside: Record<string, RegExp> = {
      [join("tasks", "types.ts")]: /^\.\.\/security\/approval-types\.js$/,
      "cli.ts": /^\.\/security\/(approval-context|approval-types|audit|canonicalization)\.js$/,
      "cli-task.ts": /^\.\/security\/canonicalization\.js$/,
      // ADR-019 MCP-D12: the MCP config loader may use parseStrictJson only.
      [join("mcp", "config.ts")]: /^\.\.\/security\/canonicalization\.js$/,
      // ADR-019 Stage M2: schema hygiene for discovered tools.
      [join("mcp", "configured-servers.ts")]: /^\.\.\/security\/canonicalization\.js$/,
    };
    for (const f of files(SRC).filter((f) => !f.startsWith(join(SRC, "security")))) {
      const rel = relative(SRC, f);
      const allow = allowedOutside[rel];
      for (const i of imports(f)) {
        if (/(canonicalization|hashing|policy-fingerprint|approval-types|approval-context|audit)\.js$/.test(i)) {
          expect(allow !== undefined && allow.test(i), `${rel} -> ${i}`).toBe(true);
        }
      }
    }
    for (const f of files(join(SRC, "security")).filter((f) => !NEW.includes(f) && f !== CTX && f !== AUDIT)) {
      for (const i of imports(f)) expect(i, relative(SRC, f)).not.toMatch(/(canonicalization|hashing|policy-fingerprint|approval-types|approval-context|audit)\.js$/);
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

describe("Stage 2 architecture (Permission Engine integration)", () => {
  const CTX = join(SRC, "security", "approval-context.ts");
  const APPROVAL_MODULES = [
    ...["canonicalization", "hashing", "policy-fingerprint", "approval-types", "approval-context"].map((n) => join(SRC, "security", `${n}.ts`)),
  ];
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("S2-1 no second authority: only tools/permissions.ts constructs allow_with_approval; security/, tasks/, cli* never construct any decision", () => {
    const producers = files(SRC).filter((f) => /kind\s*:\s*["']allow_with_approval["']/.test(strip(readFileSync(f, "utf8"))));
    expect(producers.map((f) => relative(SRC, f))).toEqual([join("tools", "permissions.ts")]);
    const nonAuth = [
      ...files(join(SRC, "security")),
      ...files(join(SRC, "tasks")),
      ...files(SRC).filter((f) => /(^|\/)cli(-task)?\.ts$/.test(relative(SRC, f))),
    ];
    for (const f of nonAuth) {
      const src = strip(readFileSync(f, "utf8"));
      expect(src, relative(SRC, f)).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    }
  });

  it("S2-2 approval modules never value-import tools/permissions or construct/return PermissionDecision", () => {
    for (const f of APPROVAL_MODULES) {
      const src = readFileSync(f, "utf8");
      const valueImports = [...src.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
      expect(valueImports.filter((i) => /permissions/.test(i)), relative(SRC, f)).toEqual([]);
      expect(strip(src), relative(SRC, f)).not.toMatch(/PermissionDecision|\.evaluate(Sync)?\s*\(/);
    }
  });

  it("S2-3 orchestrator fail-closed gate: only permission.kind === allow can reach executor.execute (D-4)", () => {
    const orch = strip(readFileSync(join(SRC, "tools", "orchestrator.ts"), "utf8"));
    const guardIdx = orch.search(/permission\.kind\s*!==\s*["']allow["']/);
    const execIdx = orch.search(/executor\.execute\s*\(/);
    expect(guardIdx).toBeGreaterThan(-1);
    expect(execIdx).toBeGreaterThan(guardIdx);
  });

  it("S2-4 approval/context modules never execute tools, dispatch, or touch orchestrator/executors", () => {
    for (const f of APPROVAL_MODULES) {
      const src = strip(readFileSync(f, "utf8"));
      expect(src, relative(SRC, f)).not.toMatch(/\.(execute|invoke|dispatch|resume|consume)\s*\(|callTool|onDispatch|ToolExecutor|DefaultToolOrchestrator/);
      for (const i of imports(f)) {
        expect(i, `${relative(SRC, f)} -> ${i}`).not.toMatch(/orchestrator|mcp\/|tasks\/|cli/);
      }
    }
  });

  it("S2-5 no autonomy elevation or ceiling mutation API in src/", () => {
    for (const f of files(SRC)) {
      const rel = relative(SRC, f);
      const src = strip(readFileSync(f, "utf8"));
      // No setter or mutation of autonomyLevel or approvalMaxRisk on any object.
      expect(src, rel).not.toMatch(/\.autonomyLevel\s*=|\.approvalMaxRisk\s*=|setAutonomy|elevateAutonomy|setApprovalMaxRisk/);
    }
  });

  it("S2-6 Permission Engine still imports only core/types and never references idempotency", () => {
    expect(imports(join(SRC, "tools", "permissions.ts"))).toEqual(["../core/types.js"]);
    expect(readFileSync(join(SRC, "tools", "permissions.ts"), "utf8")).not.toMatch(/idempot/i);
  });

  it("S2-7 approval-context.ts has no crypto import and imports only security/ siblings and type-only core/tools", () => {
    const src = readFileSync(CTX, "utf8");
    for (const i of imports(CTX)) {
      expect(i).not.toMatch(/crypto/);
      expect(i).toMatch(/^\.\/[a-z-]+\.js$|^\.\.\/tools\/(registry|permissions)\.js$|^\.\.\/core\/types\.js$/);
    }
    const valueImports = [...src.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
    expect(valueImports.filter((i) => i.startsWith("../"))).toEqual([]);
  });
});

describe("Stage 3 architecture (CLI lifecycle & persistence)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("S3-1 cli-task.ts never constructs PermissionDecision, calls evaluate, or executes tools directly", () => {
    const src = strip(readFileSync(join(SRC, "cli-task.ts"), "utf8"));
    expect(src).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    expect(src).not.toMatch(/\.evaluate(Sync)?\s*\(|\.execute\s*\(|\.invoke\s*\(|callTool/);
  });

  it("S3-2 approve() in engine.ts and approve command in cli-task.ts never call resume() or start()", () => {
    const eng = strip(readFileSync(join(SRC, "tasks", "engine.ts"), "utf8"));
    const approveStart = eng.indexOf("async approve(");
    const rejectStart = eng.indexOf("async reject(");
    expect(approveStart).toBeGreaterThan(-1);
    expect(rejectStart).toBeGreaterThan(approveStart);
    const approveBody = eng.slice(approveStart, rejectStart);
    expect(approveBody).not.toMatch(/\.(resume|start|runTask)\s*\(/);

    const cliTask = strip(readFileSync(join(SRC, "cli-task.ts"), "utf8"));
    const cmdStart = cliTask.indexOf('if (cmd === "approve"');
    const cmdEnd = cliTask.indexOf('if (cmd === "reject"');
    expect(cmdStart).toBeGreaterThan(-1);
    expect(cmdEnd).toBeGreaterThan(cmdStart);
    expect(cliTask.slice(cmdStart, cmdEnd)).not.toMatch(/\.(resume|start)\s*\(/);
  });

  it("S3-3 approval-types.ts remains the sole lifecycle transition table (tasks/types.ts delegates to approvalTransition)", () => {
    const typesSrc = strip(readFileSync(join(SRC, "tasks", "types.ts"), "utf8"));
    expect(typesSrc).toMatch(/approvalTransition\s*\(/);
    expect(typesSrc).not.toMatch(/TERMINAL_APPROVAL_STATES\s*=|const\s+LEGAL\b/);
  });

  it("S3-4 cli.ts skips MCP connection for approvals/approve/reject/revoke (S3-D6)", () => {
    const cli = strip(readFileSync(join(SRC, "cli.ts"), "utf8"));
    expect(cli).toMatch(/connectTools\s*=\s*argv\[0\]\s*===\s*"run"\s*\|\|\s*argv\[0\]\s*===\s*"resume"\s*\|\|\s*argv\[0\]\s*===\s*"request-approval"/);
  });
});

describe("Stage 4 architecture (ADR-014 A4 conformance + atomic consumption & execution)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("S4-1 ADR-014 A4 structural conformance: engine.ts never branches on idempotent in recover() or classifyTool()", () => {
    const eng = strip(readFileSync(join(SRC, "tasks", "engine.ts"), "utf8"));
    const recStart = eng.indexOf("private recover(");
    const recEnd = eng.indexOf("private async runTask(");
    expect(recStart).toBeGreaterThan(-1);
    expect(recEnd).toBeGreaterThan(recStart);
    expect(eng.slice(recStart, recEnd)).not.toMatch(/idempotent/);

    const clsStart = eng.indexOf("export function classifyTool(");
    expect(clsStart).toBeGreaterThan(-1);
    expect(eng.slice(clsStart)).not.toMatch(/idempotent/);
  });

  it("S4-2 orchestrator consumption gate (S4-D2): allow_with_approval requires onDispatch + approvalId, and Step 9 validation precedes Step 10 markDispatched & Step 11 execute", () => {
    const orch = strip(readFileSync(join(SRC, "tools", "orchestrator.ts"), "utf8"));
    const gateIdx = orch.search(/typeof\s+request\.onDispatch\s*!==\s*["']function["']/);
    const valIdx = orch.search(/this\.validator\.validate\s*\(/);
    const dispIdx = orch.search(/markDispatched\s*\(\s*\)/);
    const execIdx = orch.search(/executor\.execute\s*\(/);
    expect(gateIdx).toBeGreaterThan(-1);
    expect(valIdx).toBeGreaterThan(gateIdx);
    expect(dispIdx).toBeGreaterThan(valIdx);
    expect(execIdx).toBeGreaterThan(dispIdx);
  });

  it("S4-3 Phase 1 runtime isolation: core/runtime.ts never passes approval or onDispatch to orchestrator.invoke", () => {
    const rt = strip(readFileSync(join(SRC, "core", "runtime.ts"), "utf8"));
    expect(rt).not.toMatch(/\bapproval\s*:|\bonDispatch\b|allow_with_approval/);
  });

  it("S4-4 atomic consumption invariant: CONSUMED transition in tasks/types.ts occurs only inside step_dispatched via approvalTransition", () => {
    const typesSrc = strip(readFileSync(join(SRC, "tasks", "types.ts"), "utf8"));
    const matches = [...typesSrc.matchAll(/["']CONSUMED["']/g)];
    expect(matches.length).toBeGreaterThanOrEqual(2); // approvalTransition + state assignment
    const dispStart = typesSrc.indexOf('case "step_dispatched"');
    const dispEnd = typesSrc.indexOf('case "lock_reclaimed"');
    expect(dispStart).toBeGreaterThan(-1);
    expect(dispEnd).toBeGreaterThan(dispStart);
    for (const m of matches) {
      expect(m.index!).toBeGreaterThan(dispStart);
      expect(m.index!).toBeLessThan(dispEnd);
    }
    expect(typesSrc.slice(dispStart, dispEnd)).toMatch(/approvalTransition\s*\(\s*rec\.state\s*,\s*["']CONSUMED["']\s*\)/);
  });
});

describe("Stage 5 architecture (provenance hardening & ADR-017 §8 audit)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("S5-1 security/audit.ts is pure and decision-free (never imports permissions/orchestrator/tasks/cli or constructs decisions)", () => {
    const auditFile = join(SRC, "security", "audit.ts");
    const raw = readFileSync(auditFile, "utf8");
    const src = strip(raw);
    for (const i of imports(auditFile)) {
      expect(i).not.toMatch(/permissions|orchestrator|mcp\/|tasks\/|cli/);
    }
    expect(src).not.toMatch(/\.(evaluate|invoke|execute|dispatch|resume|consume)\s*\(|PermissionDecision|kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
  });

  it("S5-2 transitive simulated taint in engine.ts: usesSimulatedInput covers model & tool steps via isStepTaintedBySimulation", () => {
    const eng = strip(readFileSync(join(SRC, "tasks", "engine.ts"), "utf8"));
    expect(eng).toMatch(/function\s+isStepTaintedBySimulation\s*\(/);
    expect(eng).toMatch(/step\?\.simulated\s*===\s*true\s*\|\|\s*step\?\.usedSimulatedInput\s*===\s*true/);
    const fnStart = eng.indexOf("function usesSimulatedInput(");
    const fnEnd = eng.indexOf("function resolveArgs(");
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = eng.slice(fnStart, fnEnd);
    expect(body).toMatch(/spec\.kind\s*===\s*["']model["']/);
    expect(body).toMatch(/isStepTaintedBySimulation\s*\(/);
  });

  it("S5-3 engine.ts never nests an 'authorization' key inside logger fields (prevents logger.ts:56 redaction)", () => {
    const eng = strip(readFileSync(join(SRC, "tasks", "engine.ts"), "utf8"));
    const auditStart = eng.indexOf("private buildStepAudit(");
    const auditEnd = eng.indexOf("private async withLock(");
    expect(auditStart).toBeGreaterThan(-1);
    expect(auditEnd).toBeGreaterThan(auditStart);
    const body = eng.slice(auditStart, auditEnd);
    expect(body).toMatch(/task\.authorization/);
    expect(body).not.toMatch(/fields\s*:\s*\{[^}]*\bauthorization\s*:/);
    expect(body).not.toMatch(/fields\s*:\s*\{[^}]*\bargs\s*:/);
  });

  it("S5-4 audit.ts is consumed only by cli.ts and tasks/engine.ts keeps zero security/ imports", () => {
    const consumers = files(SRC).filter((f) => imports(f).some((i) => /(^|\/)audit\.js$/.test(i)));
    expect(consumers.map((f) => relative(SRC, f))).toEqual(["cli.ts"]);
    expect(imports(join(SRC, "tasks", "engine.ts")).filter((i) => /security\//.test(i))).toEqual([]);
  });
});

describe("Phase 4 Stage 1 architecture (ADR-018 bounded loop foundation)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("P4-1 tasks/loop-types.ts keeps zero security/, mcp/, providers/, ollama, or permissions imports (P4-D7)", () => {
    const loopTypes = join(SRC, "tasks", "loop-types.ts");
    for (const i of imports(loopTypes)) {
      expect(i).not.toMatch(/security\/|mcp\/|providers\/|ollama|permissions|@modelcontextprotocol/i);
    }
  });

  it("P4-2 tasks/loop-types.ts never constructs decisions, never executes tools, and has no unbounded loops", () => {
    const src = strip(readFileSync(join(SRC, "tasks", "loop-types.ts"), "utf8"));
    expect(src).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    expect(src).not.toMatch(/\.(evaluate|invoke|execute|dispatch)\s*\(|callTool|PolicyPermissionEngine/);
    expect(src).not.toMatch(/while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\)/);
  });

  it("P4-3 Phase 1 runtime isolation: core/runtime.ts remains bounded to a single tool round (SA-80)", () => {
    const rt = strip(readFileSync(join(SRC, "core", "runtime.ts"), "utf8"));
    expect(rt).not.toMatch(/loop-types|loopLimits|PLANNING|EVALUATING/);
    expect(rt).not.toMatch(/while\s*\(\s*true\s*\)/);
  });

  it("P4-5 tasks/loop-engine.ts keeps zero security/mcp/providers/permissions imports, never constructs decisions, and has no unbounded loops", () => {
    const loopEngine = join(SRC, "tasks", "loop-engine.ts");
    for (const i of imports(loopEngine)) {
      expect(i).not.toMatch(/security\/|mcp\/|providers\/|ollama|@modelcontextprotocol/i);
    }
    const raw = readFileSync(loopEngine, "utf8");
    const valueImports = [...raw.matchAll(/^import\s+(?!type)[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
    expect(valueImports.filter((i) => /permissions/.test(i))).toEqual([]);
    const src = strip(raw);
    expect(src).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    expect(src).not.toMatch(/\.(evaluate|execute)\s*\(|callTool|PolicyPermissionEngine/);
    expect(src).not.toMatch(/while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\)/);
    expect(src).not.toMatch(/\bJSON\.parse\s*\(/);
  });

  it("P4-6 tasks/engine.ts still keeps zero security/ imports after Phase 4 Stage 2 wiring", () => {
    expect(imports(join(SRC, "tasks", "engine.ts")).filter((i) => /security\//.test(i))).toEqual([]);
  });

  it("P4-7 cli.ts injects parseStrictJson into TaskEngine and preserves S3-D6 offline commands", () => {
    const cli = strip(readFileSync(join(SRC, "cli.ts"), "utf8"));
    const engineCall = cli.match(/new TaskEngine\s*\(\{[\s\S]*?\n    \}\);/)?.[0] ?? "";
    expect(engineCall).toMatch(/\bparseStrictJson\b/);
    expect(engineCall).toMatch(/\bloopLimits\b/);
    expect(engineCall).toMatch(/\bloopModel\b/);
    expect(engineCall).toMatch(/\btoolCatalog\b/);
    expect(cli).toMatch(/connectTools\s*=\s*argv\[0\]\s*===\s*"run"\s*\|\|\s*argv\[0\]\s*===\s*"resume"\s*\|\|\s*argv\[0\]\s*===\s*"request-approval"\s*\|\|\s*argv\[0\]\s*===\s*"goal"/);
  });

  it("P4-4 tasks/loop-types.ts never falls back to loose JSON.parse (uses injected StrictJsonParser port)", () => {
    const src = strip(readFileSync(join(SRC, "tasks", "loop-types.ts"), "utf8"));
    expect(src).not.toMatch(/\bJSON\.parse\s*\(/);
  });
});

describe("MCP Stage M1 architecture (config loader, ADR-019)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const CFG = join(SRC, "mcp", "config.ts");

  it("M1-1 config.ts parses only with parseStrictJson (no loose JSON.parse) and imports only fs, path, and canonicalization", () => {
    const src = strip(readFileSync(CFG, "utf8"));
    expect(src).toMatch(/parseStrictJson\s*\(/);
    expect(src).not.toMatch(/JSON\.parse/);
    expect(imports(CFG).sort()).toEqual(["../security/canonicalization.js", "node:fs", "node:path"]);
  });

  it("M1-2 config.ts never spawns processes, connects MCP, registers tools, or decides", () => {
    const src = strip(readFileSync(CFG, "utf8"));
    expect(src).not.toMatch(/child_process|\bspawn|execFile|execSync|fork\s*\(|@modelcontextprotocol/);
    expect(src).not.toMatch(/\.(evaluate|invoke|execute|register|connect|seal)\s*\(/);
    expect(src).not.toMatch(/new\s+(\w*PermissionEngine|\w*Orchestrator|\w*ToolRegistry|SdkMcpGateway)\b/);
    expect(src).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    expect(src).not.toMatch(/annotations|readOnlyHint/);
  });

  it("M1-3 config.ts is not wired into production code yet (Stage M2) and no *gateway* file exists under src/", () => {
    const users = files(SRC)
      .filter((f) => f !== CFG && imports(f).some((i) => /(^|\/)mcp\/config\.js$/.test(i)))
      .map((f) => relative(SRC, f));
    // Stage M2: wired only through the composition root (cli.ts) and its mcp/ helper.
    expect(users).toEqual(["cli.ts"]);
    expect(imports(join(SRC, "mcp", "configured-servers.ts"))).toContain("./config.js");
    expect(files(SRC).map((f) => relative(SRC, f)).filter((f) => /gateway|authority/i.test(f))).toEqual([]);
  });

  it("M1-4 config.ts enforces the file hygiene checks (regular file, owner, mode 0o022, size cap)", () => {
    const src = strip(readFileSync(CFG, "utf8"));
    expect(src).toMatch(/O_NOFOLLOW/);
    expect(src).toMatch(/\.isFile\(\)/);
    expect(src).toMatch(/st\.uid\s*!==\s*uid/);
    expect(src).toMatch(/st\.mode\s*&\s*0o022/);
    expect(src).toMatch(/MCP_CONFIG_MAX_BYTES\s*=\s*65_536/);
  });
});

describe("MCP Stage M2 architecture (CLI wiring, ADR-019)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const HELP = join(SRC, "mcp", "configured-servers.ts");

  it("M2-1 cli.ts loads MCP config only inside configuredMcp(), and configuredMcp() is called only on connecting paths", () => {
    const cli = strip(readFileSync(join(SRC, "cli.ts"), "utf8"));
    expect(cli.match(/loadMcpConfig\(/g)?.length).toBe(1);
    const start = cli.indexOf("function configuredMcp(");
    expect(start).toBeGreaterThan(-1);
    const end = cli.indexOf("\n}\n", start);
    expect(cli.slice(start, end)).toMatch(/loadMcpConfig\(/);
    // one definition + chat (tools enabled) + task (connectTools)
    expect(cli.match(/configuredMcp\(logger\)/g)?.length).toBe(2);
    expect(cli).toMatch(/const mcp = args\.toolsEnabled \? configuredMcp\(logger\) : undefined;/);
    expect(cli).toMatch(/const mcp = connectTools \? configuredMcp\(logger\) : undefined;/);
    expect(cli).toMatch(/connectTools\s*=\s*argv\[0\]\s*===\s*"run"\s*\|\|\s*argv\[0\]\s*===\s*"resume"\s*\|\|\s*argv\[0\]\s*===\s*"request-approval"\s*\|\|\s*argv\[0\]\s*===\s*"goal"/);
    expect(cli).not.toMatch(/timeServerStdioConfig/);
  });

  it("M2-2 configured-servers.ts never spreads process.env, never reads annotations, never decides or constructs security state", () => {
    const src = strip(readFileSync(HELP, "utf8"));
    expect(src).not.toMatch(/\.\.\.\s*(process\.env|parentEnv|env)\b/);
    expect(src).not.toMatch(/Object\.assign\([^)]*process\.env/);
    expect(src).not.toMatch(/annotations|readOnlyHint|destructiveHint/);
    expect(src).not.toMatch(/new\s+(\w*PermissionEngine|\w*Orchestrator|\w*ToolRegistry)\b|createSecurity(Setup|Core)|\.evaluate\s*\(/);
    expect(src).not.toMatch(/kind\s*:\s*["'](allow|deny|require_approval|allow_with_approval)["']/);
    expect(src).not.toMatch(/\benv\s*:\s*s\.env\b/);
    for (const i of imports(HELP)) expect(i).not.toMatch(/tasks\/|(^|\/)cli(-task)?\.js$|tools\/(permissions|orchestrator)|security\/(?!canonicalization\.js$)/);
  });

  it("M2-3 security setup, client lifecycle and registry are unchanged owners: only setup.ts seals/registers MCP tools via the gateway", () => {
    const setup = strip(readFileSync(join(SRC, "security", "setup.ts"), "utf8"));
    expect(setup).toMatch(/core\.registry\.seal\(\)/);
    const help = strip(readFileSync(HELP, "utf8"));
    expect(help).not.toMatch(/\.seal\s*\(/);
  });
});

describe("MCP Stage M3 architecture (lifecycle & hygiene, ADR-019)", () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const CLIENT = join(SRC, "mcp", "client.ts");
  const HELP = join(SRC, "mcp", "configured-servers.ts");

  it("M3-1 child stderr is piped, never inherited, and stderr content is never logged", () => {
    const src = strip(readFileSync(CLIENT, "utf8"));
    expect(src).toMatch(/stderr:\s*"pipe"/);
    expect(src).not.toMatch(/stderr:\s*"inherit"/);
    expect(src).not.toMatch(/stderrText|stderrTail|stderrContent/);
  });

  it("M3-2 discovery caps and output cap are enforced from the shared M1 constants", () => {
    const src = strip(readFileSync(CLIENT, "utf8"));
    expect(src).toMatch(/pages\s*>\s*MCP_MAX_LIST_PAGES/);
    expect(src).toMatch(/seenCursors\.has\(cursor\)/);
    expect(src).toMatch(/MCP_MAX_TOOL_OUTPUT_BYTES/);
    expect(strip(readFileSync(HELP, "utf8"))).toMatch(/MCP_MAX_TOOLS_TOTAL/);
  });

  it("M3-3 startup budget wraps connect and discovery; failed startups abort pending children", () => {
    const help = strip(readFileSync(HELP, "utf8"));
    expect(help.match(/withStartupBudget\(/g)?.length).toBeGreaterThanOrEqual(2);
    expect(help).toMatch(/abortPending\(/);
    expect(help).toMatch(/installMcpExitCleanup\(\)/);
  });

  it("M3-4 client.ts never retries a call and never spreads process.env; no *gateway* file exists", () => {
    const src = strip(readFileSync(CLIENT, "utf8"));
    expect(src).not.toMatch(/retry|retries/i);
    expect(src).not.toMatch(/\.\.\.\s*process\.env/);
    expect(files(SRC).map((f) => relative(SRC, f)).filter((f) => /gateway|authority/i.test(f))).toEqual([]);
  });

  it("M3-5 S3-D6 preserved: offline task commands and chat --no-tools never build the configured gateway", () => {
    const cli = strip(readFileSync(join(SRC, "cli.ts"), "utf8"));
    expect(cli).toMatch(/const mcp = args\.toolsEnabled \? configuredMcp\(logger\) : undefined;/);
    expect(cli).toMatch(/const mcp = connectTools \? configuredMcp\(logger\) : undefined;/);
  });
});


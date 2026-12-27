import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger, createMemorySink } from "../../src/observability/logger.js";
import { loadMcpConfig, parseMcpConfigText } from "../../src/mcp/config.js";
import { buildMcpServerConfigs, ConfiguredMcpGateway, resolvePassthroughEnv } from "../../src/mcp/configured-servers.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { InMemoryToolRegistry } from "../../src/tools/registry.js";
import type { ToolDefinition } from "../../src/tools/registry.js";
import { createSecuritySetup } from "../../src/security/setup.js";

const ROOT = resolve(__dirname, "..", "..");
const FIXTURE = join(ROOT, "tests", "fixtures", "config-stdio-server.ts");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const dirs: string[] = [];
const gateways: ConfiguredMcpGateway[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "vanta-m2-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (gateways.length) await gateways.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeCfg(dir: string, cfg: unknown): string {
  const p = join(dir, "mcp.json");
  writeFileSync(p, JSON.stringify(cfg), { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

function fixtureServer(id: string, tools: { name: string; readOnlyHint?: boolean }[], extra: Record<string, unknown> = {}) {
  return {
    id,
    command: process.execPath,
    args: [TSX, FIXTURE, JSON.stringify(tools)],
    cwd: ROOT,
    ...extra,
  };
}

async function setupFrom(cfgPath: string | undefined, parentEnv: NodeJS.ProcessEnv = process.env) {
  const sink = createMemorySink();
  const logger = createLogger({ level: "debug", sink: sink.sink });
  const cfg = loadMcpConfig(cfgPath === undefined ? {} : { VANTA_MCP_CONFIG: cfgPath });
  const { servers, policies } = buildMcpServerConfigs(cfg, parentEnv, logger);
  const gateway = new ConfiguredMcpGateway(logger, policies);
  gateways.push(gateway);
  const security = await createSecuritySetup({
    policy: createPolicySnapshot({ autonomyLevel: 1, dryRun: false }),
    logger,
    toolTimeoutMs: 10_000,
    mcpGateway: gateway,
    mcpServers: servers,
  });
  return { security, gateway, logs: sink.entries, servers };
}

function runCli(args: string[], env: Record<string, string | undefined>) {
  const r = spawnSync(process.execPath, [TSX, join(ROOT, "src", "cli.ts"), ...args], {
    cwd: ROOT,
    env: { ...process.env, VANTA_MODEL_ENDPOINT: "http://127.0.0.1:9", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("MCP Stage M2 wiring", () => {
  it("unset VANTA_MCP_CONFIG wires the built-in vanta-time server (get_time risk 0, idempotent)", async () => {
    const { security, servers } = await setupFrom(undefined);
    expect(servers.map((s) => s.id)).toEqual(["vanta-time"]);
    expect(security.registry.list().map((t) => [t.name, t.riskLevel, t.riskClassified, t.idempotent])).toEqual([
      ["get_time", 0, true, true],
    ]);
  }, 30_000);

  it("configured servers get classification ONLY from the local tools map; annotations cannot classify", async () => {
    const dir = tmp();
    const p = writeCfg(dir, {
      version: 1,
      servers: [
        fixtureServer("fx", [{ name: "listed_read", readOnlyHint: false }, { name: "unlisted_ro", readOnlyHint: true }, { name: "listed_write" }], {
          tools: { listed_read: { riskLevel: 3 }, listed_write: { riskLevel: 1, idempotent: true } },
        }),
      ],
    });
    const { security } = await setupFrom(p);
    const get = (n: string) => security.registry.get(n)!;
    expect(get("listed_read")).toMatchObject({ riskLevel: 3, riskClassified: true, idempotent: false, mcpServerId: "fx" });
    expect(get("listed_write")).toMatchObject({ riskLevel: 1, riskClassified: true, idempotent: true });
    expect(get("unlisted_ro")).toMatchObject({ riskLevel: 4, riskClassified: false, idempotent: false });
    expect(get("unlisted_ro").annotations).toMatchObject({ readOnlyHint: true });
    const d = await security.orchestrator.invoke({ toolName: "unlisted_ro", args: {} });
    expect(d.status).toBe("denied");
    expect(d.permission?.rule).toBe("unclassified_tool");
    expect(d.executed).toBe(false);
  }, 30_000);

  it("builtin marker keeps the built-in wiring and applies the config's tools map", async () => {
    const dir = tmp();
    const p = writeCfg(dir, { version: 1, servers: [{ id: "vanta-time", builtin: "vanta-time" }] });
    const { security } = await setupFrom(p);
    // No tools map: get_time is unlisted, so unclassified (denied).
    expect(security.registry.get("get_time")).toMatchObject({ riskClassified: false });
  }, 30_000);

  it("envPassthrough forwards ONLY listed variables", () => {
    const parent = { LISTED_TOKEN: "a", UNLISTED_SECRET: "b", VANTA_AUTONOMY_LEVEL: "4", PATH: "/bin" };
    expect(resolvePassthroughEnv(["LISTED_TOKEN"], parent, "s")).toEqual({ LISTED_TOKEN: "a" });
    expect(() => resolvePassthroughEnv(["MISSING_VAR"], parent, "s")).toThrow(/MISSING_VAR/);
    const cfg = parseMcpConfigText(
      JSON.stringify({ version: 1, servers: [fixtureServer("fx", [], { envPassthrough: ["LISTED_TOKEN"] })] }),
    );
    const { servers } = buildMcpServerConfigs(cfg, parent);
    const t = servers[0]!.transport;
    expect(t.kind).toBe("stdio");
    if (t.kind === "stdio") expect(t.env).toEqual({ LISTED_TOKEN: "a" });
  });

  it("spawned child sees forwarded vars but not unlisted parent vars", async () => {
    const dir = tmp();
    const dump = join(dir, "env-names.json");
    const p = writeCfg(dir, {
      version: 1,
      servers: [fixtureServer("fx", [{ name: "echo_tool" }], { envPassthrough: ["M2_LISTED", "FIXTURE_ENV_DUMP"] })],
    });
    await setupFrom(p, { ...process.env, M2_LISTED: "x", M2_UNLISTED_SECRET: "y", FIXTURE_ENV_DUMP: dump });
    const names = JSON.parse(readFileSync(dump, "utf8")) as string[];
    expect(names).toContain("M2_LISTED");
    expect(names).toContain("FIXTURE_ENV_DUMP");
    expect(names).not.toContain("M2_UNLISTED_SECRET");
    expect(names.filter((n) => n.startsWith("VANTA_"))).toEqual([]);
  }, 30_000);

  it("required server startup failure fails startup; optional failure warns and registers nothing", async () => {
    const dir = tmp();
    const bad = { id: "broken", command: join(dir, "does-not-exist-binary"), required: true };
    const p1 = writeCfg(dir, { version: 1, servers: [bad] });
    await expect(setupFrom(p1)).rejects.toThrow(/broken/);

    const dir2 = tmp();
    const p2 = writeCfg(dir2, {
      version: 1,
      servers: [
        { id: "vanta-time", builtin: "vanta-time", tools: { get_time: { riskLevel: 0, idempotent: true } } },
        { ...bad, required: false, tools: { ghost: { riskLevel: 0 } } },
      ],
    });
    const { security, logs } = await setupFrom(p2);
    expect(security.registry.list().map((t) => t.name)).toEqual(["get_time"]);
    expect(logs.some((e) => e.event === "mcp.optional_server_skipped")).toBe(true);
  }, 30_000);

  it("optional server with a missing envPassthrough variable is skipped; required one fails", async () => {
    const dir = tmp();
    const p = writeCfg(dir, {
      version: 1,
      servers: [fixtureServer("fx", [], { required: false, envPassthrough: ["M2_DEFINITELY_MISSING"] })],
    });
    const cfg = loadMcpConfig({ VANTA_MCP_CONFIG: p });
    const sink = createMemorySink();
    const built = buildMcpServerConfigs(cfg, {}, createLogger({ sink: sink.sink }));
    expect(built.servers).toEqual([]);
    expect(sink.entries.some((e) => e.event === "mcp.optional_server_skipped")).toBe(true);
    const p2 = writeCfg(tmp(), { version: 1, servers: [fixtureServer("fx", [], { envPassthrough: ["M2_DEFINITELY_MISSING"] })] });
    expect(() => buildMcpServerConfigs(loadMcpConfig({ VANTA_MCP_CONFIG: p2 }), {})).toThrow(/M2_DEFINITELY_MISSING/);
  });

  it("runtime bare tool-name collision across servers fails startup before seal", async () => {
    const dir = tmp();
    const p = writeCfg(dir, {
      version: 1,
      servers: [
        fixtureServer("a", [{ name: "shared_tool" }, { name: "only_a" }]),
        fixtureServer("b", [{ name: "shared_tool" }]),
      ],
    });
    await expect(setupFrom(p)).rejects.toThrow(/collision.*"shared_tool".*"a".*"b"/);
  }, 30_000);

  it("disabled servers are not started", async () => {
    const dir = tmp();
    const p = writeCfg(dir, {
      version: 1,
      servers: [
        { id: "vanta-time", builtin: "vanta-time", tools: { get_time: { riskLevel: 0 } } },
        { id: "off", command: join(dir, "nope"), enabled: false },
      ],
    });
    const { security, servers } = await setupFrom(p);
    expect(servers.map((s) => s.id)).toEqual(["vanta-time"]);
    expect(security.registry.list().map((t) => t.name)).toEqual(["get_time"]);
  }, 30_000);

  it("CLI: set-but-invalid or missing VANTA_MCP_CONFIG fails startup cleanly (no fallback)", () => {
    const dir = tmp();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, '{"version":1,"servers":[],"extra":1}', { mode: 0o600 });
    for (const path of [bad, join(dir, "missing.json")]) {
      const r = runCli(["hello"], { VANTA_MCP_CONFIG: path });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/MCP config/);
      expect(r.stderr).not.toMatch(/mcp.connected/);
    }
  }, 60_000);

  it("CLI: S3-D6 offline task commands do not load the MCP config or connect servers", () => {
    const dir = tmp();
    const missing = join(dir, "missing.json");
    for (const args of [["task", "status"], ["task", "approvals"]]) {
      const r = runCli(args, { VANTA_MCP_CONFIG: missing, VANTA_DATA_DIR: join(dir, "data") });
      expect(r.stderr, args.join(" ")).not.toMatch(/MCP config/);
      expect(r.stderr, args.join(" ")).not.toMatch(/mcp\.connected/);
      expect(r.code, args.join(" ")).not.toBe(1);
    }
    const chat = runCli(["--no-tools", "hello"], { VANTA_MCP_CONFIG: missing });
    expect(chat.stderr).not.toMatch(/MCP config/);
    expect(existsSync(missing)).toBe(false);
  }, 90_000);
});

describe("MCP Stage M2 schema hygiene", () => {
  it("a listed tool whose schema is not canonically representable is registered unclassified (denied)", async () => {
    const cfg = parseMcpConfigText(
      JSON.stringify({ version: 1, servers: [{ id: "fx", command: "x", tools: { bad_schema: { riskLevel: 0 }, good: { riskLevel: 0 } } }] }),
    );
    const { policies } = buildMcpServerConfigs(cfg, {});
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 40; i++) {
      const next: Record<string, unknown> = {};
      cur.nested = next;
      cur = next;
    }
    class FakeDiscovery extends ConfiguredMcpGateway {
      override async listTools(): Promise<ToolDefinition[]> {
        const base = { description: "", riskLevel: 4 as const, source: "mcp" as const, mcpServerId: "fx" };
        return [
          { ...base, name: "bad_schema", mcpToolName: "bad_schema", parameters: deep as ToolDefinition["parameters"] },
          { ...base, name: "good", mcpToolName: "good", parameters: { type: "object" } },
        ];
      }
    }
    const gw = new FakeDiscovery(createLogger({ sink: createMemorySink().sink }), policies);
    const registry = new InMemoryToolRegistry();
    await gw.registerTools("fx", registry);
    expect(registry.get("bad_schema")).toMatchObject({ riskLevel: 4, riskClassified: false, idempotent: false });
    expect(registry.get("good")).toMatchObject({ riskLevel: 0, riskClassified: true });
  });
});

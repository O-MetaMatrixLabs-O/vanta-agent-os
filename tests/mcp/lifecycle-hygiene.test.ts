import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  capToolOutput,
  installMcpExitCleanup,
  SdkMcpGateway,
  trackedMcpChildCount,
  truncateUtf8,
} from "../../src/mcp/client.js";
import { loadMcpConfig } from "../../src/mcp/config.js";
import { buildMcpServerConfigs, ConfiguredMcpGateway } from "../../src/mcp/configured-servers.js";
import { createLogger, createMemorySink } from "../../src/observability/logger.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecuritySetup } from "../../src/security/setup.js";

const ROOT = resolve(__dirname, "..", "..");
const FIXTURE = join(ROOT, "tests", "fixtures", "lifecycle-stdio-server.ts");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const dirs: string[] = [];
const closers: { close(): Promise<void> }[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "vanta-m3-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (closers.length) await closers.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function waitDead(pid: number, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}
async function waitFile(p: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && !existsSync(p)) await new Promise((r) => setTimeout(r, 25));
}

function fixture(id: string, opts: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id, command: process.execPath, args: [TSX, FIXTURE, JSON.stringify(opts)], cwd: ROOT, ...extra };
}

function writeCfg(cfg: unknown): string {
  const p = join(tmp(), "mcp.json");
  writeFileSync(p, JSON.stringify(cfg), { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

async function setupFrom(cfg: unknown) {
  const p = writeCfg(cfg);
  const sink = createMemorySink();
  const logger = createLogger({ level: "debug", sink: sink.sink });
  const loaded = loadMcpConfig({ VANTA_MCP_CONFIG: p });
  const { servers, policies } = buildMcpServerConfigs(loaded, process.env, logger);
  const gateway = new ConfiguredMcpGateway(logger, policies);
  closers.push(gateway);
  const security = await createSecuritySetup({
    policy: createPolicySnapshot({ autonomyLevel: 4, dryRun: false }),
    logger,
    toolTimeoutMs: 10_000,
    mcpGateway: gateway,
    mcpServers: servers,
  });
  return { security, gateway, logs: sink.entries };
}

describe("MCP Stage M3 lifecycle & hygiene", () => {
  it("startupTimeoutMs kills a hung required child and fails startup", async () => {
    const pidFile = join(tmp(), "pid");
    await expect(
      setupFrom({ version: 1, servers: [fixture("hung", { pidFile, hangInitialize: true }, { startupTimeoutMs: 1500 })] }),
    ).rejects.toThrow(/hung.*timed out/);
    await waitFile(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(await waitDead(pid)).toBe(true);
  }, 30_000);

  it("startupTimeoutMs on an optional hung server skips it, keeps others, and leaks no child", async () => {
    const pidFile = join(tmp(), "pid");
    const { security, logs } = await setupFrom({
      version: 1,
      servers: [
        { id: "vanta-time", builtin: "vanta-time", tools: { get_time: { riskLevel: 0, idempotent: true } } },
        fixture("hung", { pidFile, hangInitialize: true }, { startupTimeoutMs: 1500, required: false }),
      ],
    });
    expect(security.registry.list().map((t) => t.name)).toEqual(["get_time"]);
    expect(logs.some((e) => e.event === "mcp.optional_server_skipped")).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(await waitDead(pid)).toBe(true);
  }, 30_000);

  it("callTimeoutMs caps a hung tool call; outcome is a timeout error, not retried", async () => {
    const { security } = await setupFrom({
      version: 1,
      servers: [
        fixture("fx", { tools: ["hang", "ok"], hangTools: ["hang"] }, { callTimeoutMs: 500, tools: { hang: { riskLevel: 0 }, ok: { riskLevel: 0 } } }),
      ],
    });
    const started = Date.now();
    const r = await security.orchestrator.invoke({ toolName: "hang", args: {} });
    expect(r.ok).toBe(false);
    expect(["timeout", "tool_error"]).toContain(r.status);
    expect(Date.now() - started).toBeLessThan(5000);
    const ok = await security.orchestrator.invoke({ toolName: "ok", args: {} });
    expect(ok.status).toBe("success");
  }, 30_000);

  it("at most 1 in-flight call per server (concurrent calls are serialized)", async () => {
    const conc = join(tmp(), "conc");
    const { security } = await setupFrom({
      version: 1,
      servers: [fixture("fx", { tools: ["slow"], delayMs: 300, concurrencyFile: conc }, { tools: { slow: { riskLevel: 0 } } })],
    });
    const results = await Promise.all([1, 2, 3].map(() => security.orchestrator.invoke({ toolName: "slow", args: {} })));
    expect(results.every((r) => r.status === "success")).toBe(true);
    expect(readFileSync(conc, "utf8")).toBe("1");
  }, 30_000);

  it("pagination cap: more than 16 pages fails discovery; exactly 16 pages is accepted", async () => {
    await expect(setupFrom({ version: 1, servers: [fixture("many", { pages: 17 })] })).rejects.toThrow(/pages/);
    const { security } = await setupFrom({ version: 1, servers: [fixture("ok16", { pages: 16 })] });
    expect(security.registry.list()).toHaveLength(16);
  }, 60_000);

  it("pagination cursor loop is detected and fails cleanly", async () => {
    await expect(setupFrom({ version: 1, servers: [fixture("loop", { cursorLoop: true })] })).rejects.toThrow(/cursor|pages/);
  }, 30_000);

  it("total tools cap (256) is enforced across servers", async () => {
    const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + i);
    await expect(
      setupFrom({
        version: 1,
        servers: [fixture("a", { tools: names("a_", 200) }), fixture("b", { tools: names("b_", 57) })],
      }),
    ).rejects.toThrow(/256/);
    const { security } = await setupFrom({
      version: 1,
      servers: [fixture("a", { tools: names("a_", 200) }), fixture("b", { tools: names("b_", 56) })],
    });
    expect(security.registry.list()).toHaveLength(256);
  }, 60_000);

  it("output cap truncates >64 KiB output deterministically within the cap", async () => {
    const { security } = await setupFrom({
      version: 1,
      servers: [fixture("fx", { tools: ["big"], bigOutput: 200_000 }, { tools: { big: { riskLevel: 0 } } })],
    });
    const r1 = await security.orchestrator.invoke({ toolName: "big", args: {} });
    const r2 = await security.orchestrator.invoke({ toolName: "big", args: {} });
    expect(r1.status).toBe("success");
    expect(r1.output).toBe(r2.output);
    expect(r1.output!.endsWith("…[truncated]")).toBe(true);
    expect(Buffer.byteLength(r1.output!)).toBeLessThanOrEqual(65_536);
    expect(truncateUtf8("abc", 65_536)).toEqual({ text: "abc", truncated: false });
    const capped = capToolOutput({ isError: false, content: "ok", structured: { s: "y".repeat(70_000) } });
    expect(capped.structured).toBeUndefined();
    expect(capped.isError).toBe(false);
  }, 30_000);

  it("child stderr is piped and counted, never inherited", async () => {
    const marker = "M3_STDERR_MARKER_SECRET";
    const { gateway, logs } = await setupFrom({
      version: 1,
      servers: [fixture("fx", { tools: ["a"], stderrText: marker })],
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(gateway.stderrByteCount("fx")).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(marker);
  }, 30_000);

  it("exit-hook cleanup is idempotent and removable (no listener leak)", () => {
    const before = process.listenerCount("exit");
    const remove1 = installMcpExitCleanup();
    const remove2 = installMcpExitCleanup();
    expect(process.listenerCount("exit")).toBe(before + 1);
    remove1();
    remove2();
    expect(process.listenerCount("exit")).toBe(before);
  });

  it("close() terminates children that ignore SIGTERM and untracks them", async () => {
    const pidFile = join(tmp(), "pid");
    const before = trackedMcpChildCount();
    const { gateway } = await setupFrom({ version: 1, servers: [fixture("stubborn", { pidFile, ignoreSigterm: true, tools: ["a"] })] });
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);
    expect(trackedMcpChildCount()).toBe(before + 1);
    await gateway.close();
    expect(await waitDead(pid)).toBe(true);
    expect(trackedMcpChildCount()).toBe(before);
  }, 30_000);

  it("custom (in-memory) transports still work and are unaffected by stdio-only hygiene", async () => {
    const server = new Server({ name: "mem", version: "0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "m", inputSchema: { type: "object" } }] }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "mem-ok" }] }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const gw = new SdkMcpGateway();
    closers.push(gw);
    await gw.connect({ id: "mem", transport: { kind: "custom", create: () => ct } });
    expect((await gw.listTools("mem")).map((t) => t.name)).toEqual(["m"]);
    expect((await gw.callTool({ serverId: "mem", toolName: "m", args: {} })).content).toBe("mem-ok");
  });

  it("exit hook kills children when the parent exits without closing", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pid");
    const cfgPath = writeCfg({ version: 1, servers: [fixture("fx", { pidFile, tools: ["a"] })] });
    const src = (p: string) => JSON.stringify(join(ROOT, p));
    const noop = "{ debug(){}, info(){}, warn(){}, error(){}, log(){}, child(){ return this; } }";
    const script = join(dir, "parent.mts");
    writeFileSync(
      script,
      [
        "import { loadMcpConfig } from " + src("src/mcp/config.ts") + ";",
        "import { buildMcpServerConfigs, ConfiguredMcpGateway } from " + src("src/mcp/configured-servers.ts") + ";",
        "import { createSecuritySetup } from " + src("src/security/setup.ts") + ";",
        "import { createPolicySnapshot } from " + src("src/security/policy-snapshot.ts") + ";",
        "const loaded = loadMcpConfig({ VANTA_MCP_CONFIG: " + JSON.stringify(cfgPath) + " });",
        "const { servers, policies } = buildMcpServerConfigs(loaded, process.env);",
        "const logger = " + noop + " as never;",
        "const gw = new ConfiguredMcpGateway(logger, policies);",
        "await createSecuritySetup({ policy: createPolicySnapshot({ autonomyLevel: 1, dryRun: false }), logger, toolTimeoutMs: 5000, mcpGateway: gw, mcpServers: servers });",
        "process.exit(0);",
      ].join("\n"),
    );
    const r = spawnSync(process.execPath, [TSX, script], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    await waitFile(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(await waitDead(pid)).toBe(true);
  }, 60_000);
});

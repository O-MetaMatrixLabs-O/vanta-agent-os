/**
 * MCP Stage M4 (ADR-019): approval-invalidation end-to-end suite over configured
 * multi-server stdio MCP servers:
 *   loadMcpConfig -> buildMcpServerConfigs -> ConfiguredMcpGateway -> createSecuritySetup
 *   -> TaskEngine (+ the same ApprovalRequestBuilder logic as src/cli.ts).
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { taskMain } from "../../src/cli-task.js";
import { TaskStatus } from "../../src/core/task.js";
import type { AutonomyLevel, JsonValue } from "../../src/core/types.js";
import { loadMcpConfig } from "../../src/mcp/config.js";
import { buildMcpServerConfigs, ConfiguredMcpGateway } from "../../src/mcp/configured-servers.js";
import { silentLogger } from "../../src/observability/logger.js";
import { buildAuthorizationRequest, toApprovalContext } from "../../src/security/approval-context.js";
import { newRequestNonce, type BindingHash } from "../../src/security/approval-types.js";
import { buildAuthorizationAudit } from "../../src/security/audit.js";
import { parseStrictJson } from "../../src/security/canonicalization.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecuritySetup } from "../../src/security/setup.js";
import { TaskEngine, type ApprovalRequestBuilder } from "../../src/tasks/engine.js";
import { FileTaskStore } from "../../src/tasks/store.js";
import type { ApprovalApprover } from "../../src/tasks/types.js";
import { AjvArgumentValidator } from "../../src/tools/validation.js";

const ROOT = resolve(__dirname, "..", "..");
const FIXTURE = join(ROOT, "tests", "fixtures", "approval-stdio-server.ts");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const APPROVER: ApprovalApprover = { kind: "local_cli", user: "owner", host: "pi5", pid: 4242 };
const dirs: string[] = [];
const gateways: ConfiguredMcpGateway[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "vanta-m4-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (gateways.length) await gateways.pop()!.close();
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

function calls(file: string): Array<{ tool: string; args: Record<string, unknown> }> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

interface World {
  dir: string;
  cfgPath: string;
  storeDir: string;
  callsFile: string;
  schemaFile: string;
  pidFile: string;
}

function world(): World {
  const dir = tmp();
  return {
    dir,
    cfgPath: join(dir, "mcp.json"),
    storeDir: join(dir, "store"),
    callsFile: join(dir, "calls.jsonl"),
    schemaFile: join(dir, "schemas.json"),
    pidFile: join(dir, "pid"),
  };
}

function fixture(id: string, w: World, opts: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    id,
    command: process.execPath,
    args: [TSX, FIXTURE, JSON.stringify({ callsFile: w.callsFile, schemaFile: w.schemaFile, pidFile: w.pidFile, ...opts })],
    cwd: ROOT,
    ...extra,
  };
}

/** Multi-server config: built-in vanta-time + fixture "fx" (+ optional extra servers). */
function writeConfig(w: World, fxExtra: Record<string, unknown> = {}, opts: Record<string, unknown> = {}, more: unknown[] = []) {
  const cfg = {
    version: 1,
    servers: [
      { id: "vanta-time", builtin: "vanta-time", tools: { get_time: { riskLevel: 0, idempotent: true } } },
      fixture("fx", w, opts, {
        tools: { deploy_tool: { riskLevel: 2 }, echo_tool: { riskLevel: 0, idempotent: true } },
        ...fxExtra,
      }),
      ...more,
    ],
  };
  writeFileSync(w.cfgPath, JSON.stringify(cfg), { mode: 0o600 });
  chmodSync(w.cfgPath, 0o600);
}

interface BootOpts {
  autonomy?: AutonomyLevel;
  denylist?: string[];
  approvalMaxRisk?: number;
  toolTimeoutMs?: number;
  script?: string[];
}

/** One "process": fresh config load, fresh gateway, fresh security setup, fresh engine over the shared store. */
async function boot(w: World, o: BootOpts = {}) {
  const loaded = loadMcpConfig({ VANTA_MCP_CONFIG: w.cfgPath });
  const { servers, policies } = buildMcpServerConfigs(loaded, process.env, silentLogger);
  const gateway = new ConfiguredMcpGateway(silentLogger, policies);
  gateways.push(gateway);
  const policy = createPolicySnapshot({
    autonomyLevel: o.autonomy ?? 0,
    dryRun: false,
    toolDenylist: o.denylist ?? [],
    approvalMaxRisk: o.approvalMaxRisk ?? 2,
  });
  const security = await createSecuritySetup({
    policy,
    logger: silentLogger,
    toolTimeoutMs: o.toolTimeoutMs ?? 10_000,
    mcpGateway: gateway,
    mcpServers: servers,
  });
  const validator = new AjvArgumentValidator();
  // Mirrors the ApprovalRequestBuilder in src/cli.ts.
  const approvalBuilder: ApprovalRequestBuilder = {
    build(input) {
      const tool = security.registry.get(input.toolName);
      if (!tool) return { ok: false, reason: `tool "${input.toolName}" is not registered` };
      if (security.policy.denylist.includes(tool.name)) return { ok: false, reason: `tool "${tool.name}" is on the denylist` };
      const classified = tool.riskClassified ?? tool.source === "native";
      if (!classified) return { ok: false, reason: `tool "${tool.name}" is unclassified and cannot be approved` };
      if (tool.riskLevel === 4) return { ok: false, reason: `tool "${tool.name}" is risk 4 (never approvable)` };
      if (tool.riskLevel > security.policy.approvalMaxRisk) return { ok: false, reason: "risk exceeds approval ceiling" };
      const authReq = buildAuthorizationRequest({
        taskId: input.taskId,
        stepId: input.stepId,
        attempt: input.attempt,
        policy: security.policy,
        tool,
        resolvedArgs: input.resolvedArgs,
        rawArgs: input.rawArgs,
        stepKinds: input.stepKinds,
        simulated: input.simulated,
        requestNonce: newRequestNonce(),
        now: input.now,
      });
      if (!authReq.envelope || !authReq.evidence.recomputedBindingHash) {
        return { ok: false, reason: authReq.unrepresentableReason ?? "unrepresentable" };
      }
      const validation = validator.validate(tool, authReq.args);
      return {
        ok: true,
        approvalId: `apr-${input.now.toString(36)}-${randomUUID().slice(0, 8)}`,
        envelope: authReq.envelope,
        bindingHash: authReq.evidence.recomputedBindingHash as BindingHash,
        expiresAt: input.now + 900_000,
        schemaCheck: validation.ok ? { ok: true } : { ok: false, errors: validation.errors },
      };
    },
    prepareExecution(input) {
      if (!input.candidate) return { frozenArgs: null, recomputedBindingHash: null };
      const tool = security.registry.get(input.toolName);
      if (!tool) return { frozenArgs: null, recomputedBindingHash: null };
      const authReq = buildAuthorizationRequest({
        taskId: input.taskId,
        stepId: input.stepId,
        attempt: input.attempt,
        policy: security.policy,
        tool,
        resolvedArgs: input.resolvedArgs,
        rawArgs: input.rawArgs,
        stepKinds: input.stepKinds,
        simulated: input.simulated,
        requestNonce: input.candidate.envelope.requestNonce,
        now: input.now,
      });
      const c = input.candidate;
      return {
        approval: toApprovalContext(authReq, {
          approvalId: c.approvalId,
          state: c.state,
          taskId: c.envelope.task.taskId,
          stepId: c.envelope.step.stepId,
          attempt: c.envelope.step.attempt,
          bindingHash: c.bindingHash,
          requestedAt: c.requestedAt,
          expiresAt: c.expiresAt,
        }),
        frozenArgs: authReq.args as Record<string, JsonValue> | null,
        recomputedBindingHash: authReq.evidence.recomputedBindingHash,
      };
    },
    buildAudit(input) {
      return buildAuthorizationAudit({
        policy: security.policy,
        toolName: input.toolName,
        tool: security.registry.get(input.toolName),
        resolvedArgs: input.resolvedArgs,
        rawArgs: input.rawArgs,
        stepKinds: input.stepKinds,
        simulated: input.simulated,
        decision: input.decision.kind,
        rule: input.decision.rule,
        reason: input.decision.reason,
        approvalId: input.approvalId,
        bindingHash: input.bindingHash,
      });
    },
  };
  let modelIdx = 0;
  const store = new FileTaskStore(w.storeDir);
  const script = o.script ?? [];
  const engine = new TaskEngine({
    store,
    tools: security.orchestrator,
    toolMetadata: security.toolMetadata,
    limits: { maxAttemptsPerStep: 2, maxAttemptsTotal: 20, maxToolCalls: 10, maxDurationMs: 600_000, maxSteps: 20 },
    approvalBuilder,
    parseStrictJson,
    toolCatalog: () =>
      security.registry.list().map((t) => ({ name: t.name, description: t.description, riskLevel: t.riskLevel, parameters: t.parameters })),
    loopModel: {
      async generate() {
        const content = script[modelIdx++];
        if (content === undefined) throw new Error(`unexpected model call #${modelIdx}`);
        return { content, usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 } };
      },
    },
  });
  return { engine, store, security, gateway, policy };
}

async function closeAll() {
  while (gateways.length) await gateways.pop()!.close();
}

const DEPLOY_PLAN = JSON.stringify({ action: "tool_call", tool: "deploy_tool", args: { target: "staging" }, rationale: "deploy" });
const FINISH = JSON.stringify({ action: "finish", answer: "Deployed.", rationale: "done" });

/** Static task: create + start -> AWAITING_APPROVAL, then grant via CLI-equivalent approve. */
async function staticGrant(w: World, o: BootOpts = {}) {
  const b = await boot(w, o);
  const t = b.engine.create({ name: "m4-static", steps: [{ kind: "tool", id: "s1", tool: "deploy_tool", args: { target: "staging" } }] });
  const awaiting = await b.engine.start(t.id);
  expect(awaiting.status).toBe(TaskStatus.AWAITING_APPROVAL);
  const pending = Object.values(awaiting.approvals ?? {})[0]!;
  const code = await taskMain(["approve", t.id, "s1", "--hash", pending.bindingHash.slice(0, 12)], async () => b.engine, b.policy);
  expect(code).toBe(0);
  expect(b.engine.get(t.id).approvals![pending.approvalId]!.state).toBe("GRANTED");
  expect(calls(w.callsFile)).toHaveLength(0);
  await closeAll();
  return { taskId: t.id, approvalId: pending.approvalId, bindingHash: pending.bindingHash };
}

describe("MCP Stage M4: approval invalidation E2E over configured stdio servers (ADR-019)", () => {
  it("happy path (static): risk-2 configured stdio tool pauses, grant, resume executes once, GRANTED -> CONSUMED, §8 audit", async () => {
    const w = world();
    writeConfig(w);
    const g = await staticGrant(w);
    const b = await boot(w);
    const code = await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
    expect(code).toBe(0);
    const done = b.engine.get(g.taskId);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(done.approvals![g.approvalId]!.state).toBe("CONSUMED");
    expect(calls(w.callsFile)).toEqual([{ tool: "deploy_tool", args: { target: "staging" } }]);
    const disp = b.store.readEvents(g.taskId).find((e) => e.type === "step_dispatched") as
      | { approvalId?: string; bindingHash?: string; authorization?: { tool: { source: string; serverId: string | null } } }
      | undefined;
    expect(disp?.approvalId).toBe(g.approvalId);
    expect(disp?.bindingHash).toBe(g.bindingHash);
    expect(disp?.authorization?.tool.source).toBe("mcp");
    expect(disp?.authorization?.tool.serverId).toBe("fx");
    expect(b.security.registry.list().map((t) => t.name).sort()).toEqual(["deploy_tool", "echo_tool", "get_time"]);
  }, 60_000);

  it("happy path (goal): model-planned risk-2 call pauses, grant, resume executes without re-planning, CONSUMED", async () => {
    const w = world();
    writeConfig(w);
    const b1 = await boot(w, { script: [DEPLOY_PLAN] });
    expect(await taskMain(["goal", "Deploy staging"], async () => b1.engine, b1.policy)).toBe(3);
    const t = b1.engine.list()[0]!;
    const pending = Object.values(t.approvals ?? {})[0]!;
    expect(pending.state).toBe("PENDING");
    expect(await taskMain(["approve", t.id, "cycle-1-tool", "--hash", pending.bindingHash.slice(0, 12)], async () => b1.engine, b1.policy)).toBe(0);
    expect(calls(w.callsFile)).toHaveLength(0);
    await closeAll();

    const b2 = await boot(w, { script: [FINISH] });
    expect(await taskMain(["resume", t.id], async () => b2.engine, b2.policy)).toBe(0);
    const done = b2.engine.get(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(done.approvals![pending.approvalId]!.state).toBe("CONSUMED");
    expect(calls(w.callsFile)).toEqual([{ tool: "deploy_tool", args: { target: "staging" } }]);
    const disp = b2.store.readEvents(t.id).find((e) => e.type === "step_dispatched") as { approvalId?: string; authorization?: unknown } | undefined;
    expect(disp?.approvalId).toBe(pending.approvalId);
    expect(disp?.authorization).toBeDefined();
  }, 60_000);

  it("schema drift: tool inputSchema changes between grant and resume -> approval invalidated, tool not invoked, not consumed", async () => {
    const w = world();
    writeConfig(w);
    const g = await staticGrant(w);
    writeFileSync(w.schemaFile, JSON.stringify({ deploy_tool: { type: "object", properties: { target: { type: "string" }, force: { type: "boolean" } } } }));
    const b = await boot(w);
    await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
    const after = b.engine.get(g.taskId);
    expect(after.status).not.toBe(TaskStatus.COMPLETED);
    expect(after.approvals![g.approvalId]!.state).not.toBe("CONSUMED");
    expect(after.approvals![g.approvalId]!.state).not.toBe("GRANTED");
    expect(calls(w.callsFile)).toHaveLength(0);
    expect(b.store.readEvents(g.taskId).some((e) => e.type === "approval_invalidated")).toBe(true);
  }, 60_000);

  it("schema drift (goal mode): changed inputSchema invalidates the granted approval on resume", async () => {
    const w = world();
    writeConfig(w);
    const b1 = await boot(w, { script: [DEPLOY_PLAN] });
    await taskMain(["goal", "Deploy staging"], async () => b1.engine, b1.policy);
    const t = b1.engine.list()[0]!;
    const pending = Object.values(t.approvals ?? {})[0]!;
    await taskMain(["approve", t.id, "cycle-1-tool", "--hash", pending.bindingHash.slice(0, 12)], async () => b1.engine, b1.policy);
    await closeAll();
    writeFileSync(w.schemaFile, JSON.stringify({ deploy_tool: { type: "object", properties: { target: { type: "string" } }, required: ["target"] } }));
    const b2 = await boot(w, { script: [FINISH] });
    await taskMain(["resume", t.id], async () => b2.engine, b2.policy);
    const after = b2.engine.get(t.id);
    expect(after.status).not.toBe(TaskStatus.COMPLETED);
    expect(after.approvals![pending.approvalId]!.state).not.toBe("CONSUMED");
    expect(calls(w.callsFile)).toHaveLength(0);
  }, 60_000);

  for (const change of [
    { label: "riskLevel 2 -> 3", tools: { deploy_tool: { riskLevel: 3 }, echo_tool: { riskLevel: 0, idempotent: true } } },
    { label: "idempotent false -> true", tools: { deploy_tool: { riskLevel: 2, idempotent: true }, echo_tool: { riskLevel: 0, idempotent: true } } },
  ]) {
    it(`local risk-map change (${change.label}) between grant and resume -> approval invalidated, tool not invoked`, async () => {
      const w = world();
      writeConfig(w);
      const g = await staticGrant(w, { approvalMaxRisk: 3 });
      writeConfig(w, { tools: change.tools });
      const b = await boot(w, { approvalMaxRisk: 3 });
      await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
      const after = b.engine.get(g.taskId);
      expect(after.status).not.toBe(TaskStatus.COMPLETED);
      expect(after.approvals![g.approvalId]!.state).not.toBe("CONSUMED");
      expect(after.approvals![g.approvalId]!.state).not.toBe("GRANTED");
      expect(calls(w.callsFile)).toHaveLength(0);
    }, 60_000);
  }

  it("approval ceiling change (approvalMaxRisk 2 -> 3, policyHash only) between grant and resume -> approval invalidated, not invoked", async () => {
    const w = world();
    writeConfig(w);
    const g = await staticGrant(w, { approvalMaxRisk: 2 });
    const b = await boot(w, { approvalMaxRisk: 3 });
    await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
    const after = b.engine.get(g.taskId);
    expect(after.status).not.toBe(TaskStatus.COMPLETED);
    expect(after.approvals![g.approvalId]!.state).not.toBe("CONSUMED");
    expect(after.approvals![g.approvalId]!.state).not.toBe("GRANTED");
    expect(calls(w.callsFile)).toHaveLength(0);
    expect(b.store.readEvents(g.taskId).some((e) => e.type === "approval_invalidated")).toBe(true);
  }, 60_000);

  it("tool removed from local tools map between grant and resume -> unclassified, denied fail-closed, not invoked", async () => {
    const w = world();
    writeConfig(w, {}, { readOnlyHint: true });
    const g = await staticGrant(w);
    writeConfig(w, { tools: { echo_tool: { riskLevel: 0, idempotent: true } } }, { readOnlyHint: true });
    const b = await boot(w);
    const def = b.security.registry.get("deploy_tool")!;
    expect(def.riskClassified).toBe(false);
    await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
    const after = b.engine.get(g.taskId);
    expect(after.status).not.toBe(TaskStatus.COMPLETED);
    expect(after.approvals![g.approvalId]!.state).not.toBe("CONSUMED");
    expect(calls(w.callsFile)).toHaveLength(0);
  }, 60_000);

  it("global deny-list change between grant and resume -> hard denial wins over granted approval, not invoked", async () => {
    const w = world();
    writeConfig(w);
    const g = await staticGrant(w);
    const b = await boot(w, { denylist: ["deploy_tool"] });
    await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
    const after = b.engine.get(g.taskId);
    expect(after.status).not.toBe(TaskStatus.COMPLETED);
    expect(after.approvals![g.approvalId]!.state).not.toBe("CONSUMED");
    expect(calls(w.callsFile)).toHaveLength(0);
  }, 60_000);

  it("server id change between grant and resume -> approval invalidated, tool not invoked", async () => {
    const w = world();
    writeConfig(w);
    const g = await staticGrant(w);
    writeConfig(w, { id: "fx-renamed" });
    const b = await boot(w);
    expect(b.security.registry.get("deploy_tool")?.mcpServerId).toBe("fx-renamed");
    await taskMain(["resume", g.taskId], async () => b.engine, b.policy);
    const after = b.engine.get(g.taskId);
    expect(after.status).not.toBe(TaskStatus.COMPLETED);
    expect(after.approvals![g.approvalId]!.state).not.toBe("CONSUMED");
    expect(calls(w.callsFile)).toHaveLength(0);
  }, 60_000);

  it("hung discovery: server connects but never answers tools/list -> aborted within startupTimeoutMs, child killed", async () => {
    const w = world();
    writeConfig(w, { startupTimeoutMs: 1500 }, { hangList: true });
    const started = Date.now();
    await expect(boot(w)).rejects.toThrow(/fx.*timed out during discovery/);
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(w.pidFile, "utf8"));
    expect(await waitDead(pid)).toBe(true);
  }, 30_000);

  it("hung discovery on an optional server is skipped within startupTimeoutMs and leaks no child", async () => {
    const w = world();
    writeConfig(w, { startupTimeoutMs: 1500, required: false }, { hangList: true });
    const b = await boot(w);
    expect(b.security.registry.list().map((t) => t.name)).toEqual(["get_time"]);
    const pid = Number(readFileSync(w.pidFile, "utf8"));
    expect(await waitDead(pid)).toBe(true);
  }, 30_000);

  it("post-dispatch callTimeoutMs on an idempotent configured tool -> BLOCKED with outcomeUnknown, never replayed", async () => {
    const w = world();
    writeConfig(
      w,
      { callTimeoutMs: 300, tools: { deploy_tool: { riskLevel: 0, idempotent: true }, echo_tool: { riskLevel: 0, idempotent: true } } },
      { hangTools: ["deploy_tool"] },
    );
    const b = await boot(w, { autonomy: 2, toolTimeoutMs: 10_000 });
    expect(b.security.registry.get("deploy_tool")?.idempotent).toBe(true);
    const t = b.engine.create({ name: "m4-timeout", steps: [{ kind: "tool", id: "s1", tool: "deploy_tool", args: { target: "prod" } }] });
    const res = await b.engine.start(t.id);
    expect(res.status).toBe(TaskStatus.BLOCKED);
    expect(res.steps.find((s) => s.id === "s1")?.outcomeUnknown).toBe(true);
    expect(calls(w.callsFile)).toHaveLength(1);
    await closeAll();

    const b2 = await boot(w, { autonomy: 2, toolTimeoutMs: 10_000 });
    const again = await b2.engine.resume(t.id);
    expect(again.status).toBe(TaskStatus.BLOCKED);
    expect(calls(w.callsFile)).toHaveLength(1);
  }, 60_000);
});

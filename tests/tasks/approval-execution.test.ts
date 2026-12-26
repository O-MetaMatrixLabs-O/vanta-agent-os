import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TaskStatus } from "../../src/core/task.js";
import type { AutonomyLevel, JsonValue, RiskLevel } from "../../src/core/types.js";
import { silentLogger } from "../../src/observability/logger.js";
import { buildAuthorizationRequest, toApprovalContext } from "../../src/security/approval-context.js";
import { newRequestNonce, type BindingHash } from "../../src/security/approval-types.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecurityCore } from "../../src/security/setup.js";
import { FakeClock } from "../../src/tasks/clock.js";
import {
  TaskEngine,
  TaskEngineError,
  type ApprovalBuildInput,
  type ApprovalBuildResult,
  type ApprovalRequestBuilder,
} from "../../src/tasks/engine.js";
import { FileTaskStore, TaskLockedError } from "../../src/tasks/store.js";
import { reduce, type ApprovalApprover } from "../../src/tasks/types.js";
import type { ToolExecutionOutput } from "../../src/tools/orchestrator.js";
import { AjvArgumentValidator } from "../../src/tools/validation.js";
import { createHarness } from "../helpers/fakes.js";
import { DEFAULT_LIMITS, fakeLockEnv, hangUntilAbort, tmpDataDir, type ToolCallRecord } from "./helpers.js";

const APPROVER: ApprovalApprover = { kind: "local_cli", user: "owner", host: "pi5", pid: 4242 };

function makeApprovalExecEnv(opts: {
  dir?: string;
  autonomy?: AutonomyLevel;
  approvalMaxRisk?: number;
  denylist?: string[];
  dryRun?: boolean;
  clock?: FakeClock;
  calls?: ToolCallRecord[];
  toolTimeoutMs?: number;
  handlers?: Record<string, (args: Record<string, JsonValue>, signal: AbortSignal) => ToolExecutionOutput | Promise<ToolExecutionOutput>>;
  preDispatchFail?: Record<string, () => Error | undefined>;
  extraTools?: Array<{ name: string; riskLevel: RiskLevel; idempotent?: boolean; parameters?: JsonValue }>;
  lockEnv?: ReturnType<typeof fakeLockEnv>;
  onCallInspectStore?: (store: FileTaskStore, taskId: string) => void;
} = {}) {
  const dir = opts.dir ?? tmpDataDir();
  const clock = opts.clock ?? new FakeClock(1_800_000_000_000);
  const calls = opts.calls ?? [];
  const handlers = opts.handlers ?? {};
  const policy = createPolicySnapshot({
    autonomyLevel: opts.autonomy ?? 0,
    approvalMaxRisk: opts.approvalMaxRisk ?? 2,
    toolDenylist: opts.denylist ?? [],
    dryRun: opts.dryRun ?? false,
  });
  const store = new FileTaskStore(dir, opts.lockEnv);
  const { registry, orchestrator } = createSecurityCore({
    policy,
    logger: silentLogger,
    toolTimeoutMs: opts.toolTimeoutMs ?? 5_000,
    nativeExecutor: {
      reportsDispatch: Boolean(opts.preDispatchFail),
      async execute(tool, args, { signal, onDispatch }) {
        const preErr = opts.preDispatchFail?.[tool.name]?.();
        if (preErr) throw preErr;
        if (opts.preDispatchFail) onDispatch?.();
        calls.push({ name: tool.name, args, signal });
        const h = handlers[tool.name];
        return h ? h(args, signal) : { isError: false, content: `${tool.name}:${JSON.stringify(args)}` };
      },
    },
  });

  const tools: Array<{ name: string; riskLevel: RiskLevel; idempotent?: boolean; parameters?: JsonValue }> = opts.extraTools ?? [
    {
      name: "write_x",
      riskLevel: 1 as RiskLevel,
      idempotent: false,
      parameters: { type: "object", properties: { path: { type: "string" }, count: { type: "number" } }, required: ["path"], additionalProperties: false },
    },
    {
      name: "read_idem",
      riskLevel: 0 as RiskLevel,
      idempotent: true,
      parameters: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
    },
  ];
  for (const t of tools) {
    registry.register({
      name: t.name,
      description: t.name,
      source: "native",
      riskLevel: t.riskLevel,
      riskClassified: true,
      idempotent: t.idempotent,
      parameters: t.parameters ?? { type: "object" },
    });
  }
  registry.seal();

  const validator = new AjvArgumentValidator();
  let seq = 0;
  const approvalBuilder: ApprovalRequestBuilder = {
    build(input: ApprovalBuildInput): ApprovalBuildResult {
      const tool = registry.get(input.toolName);
      if (!tool) return { ok: false, reason: `tool "${input.toolName}" not registered` };
      if (policy.denylist.includes(tool.name)) return { ok: false, reason: "denylist" };
      if (tool.riskLevel === 4 || tool.riskLevel > policy.approvalMaxRisk) return { ok: false, reason: "exceeds ceiling" };
      if (policy.dryRun && tool.riskLevel > 0) return { ok: false, reason: "dry-run" };
      const authReq = buildAuthorizationRequest({
        taskId: input.taskId,
        stepId: input.stepId,
        attempt: input.attempt,
        policy,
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
      const v = validator.validate(tool, authReq.args);
      return {
        ok: true,
        approvalId: `apr-${++seq}`,
        envelope: authReq.envelope,
        bindingHash: authReq.evidence.recomputedBindingHash as BindingHash,
        expiresAt: input.now + (input.ttlMs ?? 900_000),
        schemaCheck: v.ok ? { ok: true } : { ok: false, errors: v.errors },
      };
    },
    prepareExecution(input) {
      if (!input.candidate) return { frozenArgs: null, recomputedBindingHash: null };
      const tool = registry.get(input.toolName);
      if (!tool) return { frozenArgs: null, recomputedBindingHash: null };
      const authReq = buildAuthorizationRequest({
        taskId: input.taskId,
        stepId: input.stepId,
        attempt: input.attempt,
        policy,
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
  };

  const engine = new TaskEngine({
    store,
    tools: orchestrator,
    toolMetadata: registry,
    limits: DEFAULT_LIMITS,
    clock,
    logger: silentLogger,
    approvalBuilder,
  });

  return { dir, clock, calls, policy, registry, orchestrator, store, engine, approvalBuilder };
}

describe("Stage 4: atomic consumption, execution, crash & ADR-014 A4 (ADR-017)", () => {
  it("SA-49 & SA-62: matching approval → resume executes once with frozen args, step_dispatched persisted BEFORE execute with approvalId & bindingHash, state CONSUMED", async () => {
    let dispatchedOnDiskDuringExec = false;
    let receivedArgs: Record<string, JsonValue> | undefined;
    let storeRef!: FileTaskStore;
    let taskId = "";
    const env = makeApprovalExecEnv({
      handlers: {
        write_x(args) {
          receivedArgs = args;
          const evs = storeRef.readEvents(taskId);
          const disp = evs.find((e) => e.type === "step_dispatched");
          dispatchedOnDiskDuringExec = Boolean(disp && disp.type === "step_dispatched" && disp.approvalId);
          return { isError: false, content: "written" };
        },
      },
    });
    storeRef = env.store;
    const t = env.engine.create({ name: "sa49", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/a", count: 1 } }] });
    taskId = t.id;
    const awaiting = await env.engine.start(t.id);
    expect(awaiting.status).toBe(TaskStatus.AWAITING_APPROVAL);
    const pending = Object.values(awaiting.approvals!)[0]!;
    expect(pending.state).toBe("PENDING");

    const granted = await env.engine.approve(t.id, "s1", pending.bindingHash.slice(0, 12), APPROVER);
    expect(granted.state).toBe("GRANTED");
    expect(env.calls).toHaveLength(0);

    const done = await env.engine.resume(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(done.steps[0]).toMatchObject({ status: "SUCCEEDED", attempts: 1, output: "written" });
    expect(env.calls).toHaveLength(1);
    expect(dispatchedOnDiskDuringExec).toBe(true);
    expect(Object.isFrozen(receivedArgs)).toBe(true);
    expect(done.approvals![granted.approvalId]!.state).toBe("CONSUMED");

    const dispEvent = env.store.readEvents(t.id).find((e) => e.type === "step_dispatched");
    expect(dispEvent).toMatchObject({
      type: "step_dispatched",
      stepId: "s1",
      attempt: 1,
      approvalId: granted.approvalId,
      bindingHash: granted.bindingHash,
    });
  });

  it("SA-50: second use / double consumption of a CONSUMED approval is rejected by reducer and PE", async () => {
    const env = makeApprovalExecEnv();
    const t = env.engine.create({ name: "sa50", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/a" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    const g = await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);
    const done = await env.engine.resume(t.id);
    expect(done.approvals![g.approvalId]!.state).toBe("CONSUMED");

    // Attempting to apply a second step_dispatched with the same approvalId throws via approvalTransition.
    const fakeOpen = { ...done, status: TaskStatus.EXECUTING as typeof done.status, openIntent: { stepId: "s1", attempt: 1, idempotent: false, dispatched: false } };
    expect(() =>
      reduce(fakeOpen, {
        type: "step_dispatched",
        at: env.clock.now(),
        stepId: "s1",
        attempt: 1,
        approvalId: g.approvalId,
        bindingHash: g.bindingHash,
      }),
    ).toThrow(/CONSUMED.*CONSUMED|illegal/i);
  });

  it("SA-51 & SA-63: two consumers race resume under per-task lock (one executes, loser gets TaskLockedError); approve while EXECUTING refused", async () => {
    let releaseExec!: () => void;
    let execStarted = false;
    const lockEnvA = fakeLockEnv({ pid: 100, live: { 100: "alive", 200: "alive" }, start: { 100: "1000", 200: "2000" } });
    const lockEnvB = fakeLockEnv({ pid: 200, live: { 100: "alive", 200: "alive" }, start: { 100: "1000", 200: "2000" } });
    const envA = makeApprovalExecEnv({
      lockEnv: lockEnvA,
      handlers: {
        write_x: () =>
          new Promise((resolve) => {
            execStarted = true;
            releaseExec = () => resolve({ isError: false, content: "done" });
          }),
      },
    });
    const envB = makeApprovalExecEnv({ dir: envA.dir, lockEnv: lockEnvB });

    const t = envA.engine.create({ name: "sa51", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/race" } }] });
    const aw = await envA.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await envA.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    const pA = envA.engine.resume(t.id);
    while (!execStarted) await new Promise((r) => setImmediate(r));

    // Competing resume AND competing approve both fail with TaskLockedError while A holds the lock.
    await expect(envB.engine.resume(t.id)).rejects.toThrow(TaskLockedError);
    await expect(envB.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER)).rejects.toThrow(TaskLockedError);

    releaseExec();
    const resA = await pA;
    expect(resA.status).toBe(TaskStatus.COMPLETED);
    expect(envA.calls).toHaveLength(1);
    expect(envB.calls).toHaveLength(0);

    // After A finishes, B sees COMPLETED & CONSUMED and executes nothing.
    const resB = await envB.engine.resume(t.id);
    expect(resB.status).toBe(TaskStatus.COMPLETED);
    expect(resB.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(envB.calls).toHaveLength(0);
  });

  it("SA-52 (S4-D3): step_dispatched write failure aborts execution, preserves GRANTED approval & attempt=0, usable once on next resume", async () => {
    const env = makeApprovalExecEnv();
    const t = env.engine.create({ name: "sa52", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/disk" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    const origAppend = env.store.append.bind(env.store);
    let failOnce = true;
    env.store.append = (id, ev) => {
      if (ev.type === "step_dispatched" && failOnce) {
        failOnce = false;
        throw new Error("ENOSPC: disk full");
      }
      origAppend(id, ev);
    };

    const first = await env.engine.resume(t.id);
    expect(env.calls).toHaveLength(0);
    expect(first.status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(first.steps[0]!.attempts).toBe(0);
    expect(first.approvals![p.approvalId]!.state).toBe("GRANTED");

    // Next resume (disk recovered) consumes the exact same GRANTED approval once.
    const second = await env.engine.resume(t.id);
    expect(second.status).toBe(TaskStatus.COMPLETED);
    expect(second.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(env.calls).toHaveLength(1);
  });

  it("SA-53 & SA-54: crash before consumption & torn step_dispatched line preserve GRANTED approval and allow single use on resume", async () => {
    const env = makeApprovalExecEnv();
    const t = env.engine.create({ name: "sa53", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/torn" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    // Simulate process crash after step_started (dispatched: false) + torn partial step_dispatched line.
    env.store.append(t.id, { type: "status", at: env.clock.now(), to: TaskStatus.EXECUTING });
    env.store.append(t.id, { type: "step_started", at: env.clock.now(), stepId: "s1", attempt: 1, idempotent: false });
    appendFileSync(join(env.dir, "tasks", t.id, "events.jsonl"), '{"type":"step_dispatched","stepId":"s1"');

    const resumed = await env.engine.resume(t.id);
    expect(resumed.status).toBe(TaskStatus.COMPLETED);
    expect(resumed.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(env.calls).toHaveLength(1);
    expect(env.store.readEvents(t.id).some((e) => e.type === "log_tail_repaired")).toBe(true);
  });

  it("SA-55 & SA-82 (ADR-014 A4): crash after step_dispatched (both non-idempotent and idempotent) → BLOCKED + outcomeUnknown, CONSUMED, unapprovable & unreplayable", async () => {
    for (const [toolName, args, idempotent] of [
      ["write_x", { path: "/tmp/c" }, false],
      ["read_idem", { q: "now" }, true],
    ] as const) {
      const env = makeApprovalExecEnv();
      const t = env.engine.create({ name: `sa55-${toolName}`, steps: [{ kind: "tool", id: "s1", tool: toolName, args }] });
      const aw = await env.engine.start(t.id);
      const p = Object.values(aw.approvals!)[0]!;
      const g = await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

      // Simulate durable step_dispatched written right before crash.
      env.store.append(t.id, { type: "status", at: env.clock.now(), to: TaskStatus.EXECUTING });
      env.store.append(t.id, { type: "step_started", at: env.clock.now(), stepId: "s1", attempt: 1, idempotent });
      env.store.append(t.id, { type: "step_dispatched", at: env.clock.now(), stepId: "s1", attempt: 1, approvalId: g.approvalId, bindingHash: g.bindingHash });

      const rec = await env.engine.resume(t.id);
      expect(rec.status, toolName).toBe(TaskStatus.BLOCKED);
      expect(rec.steps[0]!.outcomeUnknown, toolName).toBe(true);
      expect(rec.approvals![g.approvalId]!.state, toolName).toBe("CONSUMED");
      expect(env.calls, toolName).toHaveLength(0);

      // SA-82: neither request-approval, approve, nor resume can unblock or replay BLOCKED.
      await expect(env.engine.requestApproval(t.id, "s1")).rejects.toThrow(TaskEngineError);
      await expect(env.engine.approve(t.id, "s1", g.bindingHash.slice(0, 10), APPROVER)).rejects.toThrow(TaskEngineError);
      expect((await env.engine.resume(t.id)).status).toBe(TaskStatus.BLOCKED);
      expect(env.calls, toolName).toHaveLength(0);
    }
  });

  it("SA-56 & SA-57 (ADR-014 A4): timeout after approved send on idempotent tool → BLOCKED (not retry), CONSUMED, 1 call", async () => {
    const env = makeApprovalExecEnv({ toolTimeoutMs: 25, handlers: { read_idem: (_a, sig) => hangUntilAbort()({}, { signal: sig }) } });
    const t = env.engine.create({ name: "sa57", steps: [{ kind: "tool", id: "s1", tool: "read_idem", args: { q: "x" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true, attempts: 1 });
    expect(r.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(env.calls).toHaveLength(1);
  });

  it("SA-58 (S4-D3): known pre-send failure does NOT consume approval; usable once after recovery", async () => {
    let disconnected = true;
    const env = makeApprovalExecEnv({
      preDispatchFail: { write_x: () => (disconnected ? new Error("MCP server not connected") : undefined) },
    });
    const t = env.engine.create({ name: "sa58", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/pre" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    const r1 = await env.engine.resume(t.id);
    expect(r1.status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(r1.steps[0]!.attempts).toBe(0);
    expect(r1.approvals![p.approvalId]!.state).toBe("GRANTED");
    expect(env.calls).toHaveLength(0);

    disconnected = false;
    const r2 = await env.engine.resume(t.id);
    expect(r2.status).toBe(TaskStatus.COMPLETED);
    expect(r2.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(env.calls).toHaveLength(1);
  });

  it("SA-59: Step 9 schema validation failure with GRANTED approval NEVER consumes approval and sends nothing", async () => {
    const env = makeApprovalExecEnv();
    // Missing required `path` property → fails Ajv schema validation.
    const t = env.engine.create({ name: "sa59", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { count: 5 } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    expect(p.schemaCheck?.ok).toBe(false);
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.steps[0]!.lastResultStatus).toBe("invalid_arguments");
    expect(env.calls).toHaveLength(0);
    expect(env.store.readEvents(t.id).some((e) => e.type === "step_dispatched")).toBe(false);
    expect(r.approvals![p.approvalId]!.state).not.toBe("CONSUMED");
  });

  it("SA-60: MCP/tool isError after approved send → FAILED, CONSUMED, no retry", async () => {
    const env = makeApprovalExecEnv({
      handlers: { write_x: () => ({ isError: true, content: "quota exceeded" }) },
    });
    const t = env.engine.create({ name: "sa60", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/e" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(env.calls).toHaveLength(1);
  });

  it("SA-61: expired approval at resume → approval_expired, stays AWAITING_APPROVAL, no auto re-request, 0 calls", async () => {
    const clock = new FakeClock(1_800_000_000_000);
    const env = makeApprovalExecEnv({ clock });
    const t = env.engine.create({ name: "sa61", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/exp" } }] });
    const aw = await env.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    clock.advance(900_001);
    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(r.approvals![p.approvalId]!.state).toBe("EXPIRED");
    expect(Object.keys(r.approvals!)).toHaveLength(1); // no auto re-request
    expect(env.calls).toHaveLength(0);
  });

  it("SA-32 & SA-84: policy change after grant → approval_invalidated, stays AWAITING_APPROVAL, no auto re-request, 0 calls", async () => {
    const env1 = makeApprovalExecEnv({ autonomy: 0, approvalMaxRisk: 2 });
    const t = env1.engine.create({ name: "sa32", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/pol" } }] });
    const aw = await env1.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env1.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    // Ceiling changed from 2 → 3 changes policyFingerprint → binding mismatch.
    const env2 = makeApprovalExecEnv({ dir: env1.dir, clock: env1.clock, autonomy: 0, approvalMaxRisk: 3 });
    const r = await env2.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(r.approvals![p.approvalId]!.state).toBe("INVALIDATED");
    expect(Object.keys(r.approvals!)).toHaveLength(1); // no auto re-request
    expect(env2.calls).toHaveLength(0);
    expect(env2.store.readEvents(t.id).some((e) => e.type === "approval_invalidated" && e.reason === "binding_mismatch")).toBe(true);
  });

  it("SA-36: policy now allows (autonomy raised) → executes as allow without consuming approval", async () => {
    const env1 = makeApprovalExecEnv({ autonomy: 0 });
    const t = env1.engine.create({ name: "sa36", steps: [{ kind: "tool", id: "s1", tool: "write_x", args: { path: "/tmp/up" } }] });
    const aw = await env1.engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await env1.engine.approve(t.id, "s1", p.bindingHash.slice(0, 10), APPROVER);

    // Autonomy raised to 1: write_x (risk 1) is now allowed by policy without approval.
    const env2 = makeApprovalExecEnv({ dir: env1.dir, clock: env1.clock, autonomy: 1 });
    const r = await env2.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(env2.calls).toHaveLength(1);
    expect(r.approvals![p.approvalId]!.state).not.toBe("CONSUMED");
    const disp = env2.store.readEvents(t.id).find((e) => e.type === "step_dispatched");
    expect(disp && disp.type === "step_dispatched" ? disp.approvalId : "bad").toBeUndefined();
  });

  it("Stage 2 O-4 E2E: deep-frozen null-prototype canonicalCopy args validate via Ajv and execute over InMemoryTransport MCP", async () => {
    const h = createHarness({ policy: { autonomyLevel: 0, approvalMaxRisk: 2 } });
    let receivedOnServer: Record<string, unknown> | undefined;
    const server = new McpServer({ name: "o4", version: "0.0.0" });
    server.registerTool(
      "echo_nested",
      {
        description: "echoes nested object",
        inputSchema: { meta: z.object({ tag: z.string(), n: z.number() }) },
      },
      async (args) => {
        receivedOnServer = args as Record<string, unknown>;
        return { content: [{ type: "text", text: JSON.stringify(args) }] };
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await h.gateway.connect({ id: "o4s", transport: { kind: "custom", create: () => ct }, toolRisk: { echo_nested: 1 } });
    await h.gateway.registerTools("o4s", h.registry);
    h.registry.seal();

    const policy = createPolicySnapshot({ autonomyLevel: 0, approvalMaxRisk: 2, dryRun: false });
    const clock = new FakeClock(1_800_000_000_000);
    const store = new FileTaskStore(tmpDataDir());
    const builder: ApprovalRequestBuilder = {
      build(input) {
        const tool = h.registry.get(input.toolName)!;
        const authReq = buildAuthorizationRequest({
          taskId: input.taskId,
          stepId: input.stepId,
          attempt: input.attempt,
          policy,
          tool,
          resolvedArgs: input.resolvedArgs,
          rawArgs: input.rawArgs,
          stepKinds: input.stepKinds,
          simulated: input.simulated,
          requestNonce: newRequestNonce(),
          now: input.now,
        });
        return {
          ok: true,
          approvalId: "apr-o4",
          envelope: authReq.envelope!,
          bindingHash: authReq.evidence.recomputedBindingHash as BindingHash,
          expiresAt: input.now + 900_000,
        };
      },
      prepareExecution(input) {
        const tool = h.registry.get(input.toolName)!;
        const c = input.candidate!;
        const authReq = buildAuthorizationRequest({
          taskId: input.taskId,
          stepId: input.stepId,
          attempt: input.attempt,
          policy,
          tool,
          resolvedArgs: input.resolvedArgs,
          rawArgs: input.rawArgs,
          stepKinds: input.stepKinds,
          simulated: input.simulated,
          requestNonce: c.envelope.requestNonce,
          now: input.now,
        });
        expect(Object.isFrozen(authReq.args)).toBe(true);
        expect(Object.isFrozen((authReq.args as { meta: object }).meta)).toBe(true);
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
          frozenArgs: authReq.args as Record<string, JsonValue>,
          recomputedBindingHash: authReq.evidence.recomputedBindingHash,
        };
      },
    };

    const engine = new TaskEngine({ store, tools: h.orchestrator, toolMetadata: h.registry, limits: DEFAULT_LIMITS, clock, approvalBuilder: builder });
    const t = engine.create({ name: "o4", steps: [{ kind: "tool", id: "s1", tool: "echo_nested", args: { meta: { tag: "pi5", n: 7 } } }] });
    const aw = await engine.start(t.id);
    const p = Object.values(aw.approvals!)[0]!;
    await engine.approve(t.id, "s1", p.bindingHash.slice(0, 12), APPROVER);

    const done = await engine.resume(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(done.approvals![p.approvalId]!.state).toBe("CONSUMED");
    expect(receivedOnServer).toEqual({ meta: { tag: "pi5", n: 7 } });
    await h.gateway.close();
  });
});

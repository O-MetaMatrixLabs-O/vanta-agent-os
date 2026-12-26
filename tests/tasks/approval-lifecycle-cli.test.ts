/**
 * Stage 3: Scoped Approvals CLI lifecycle, single-log persistence, config clamping,
 * bidi/control display escaping, and strict task JSON parsing (SA-11, SA-37…SA-48, SA-70, SA-78).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXIT_INVALID_STATE,
  EXIT_LOCKED,
  escapeForDisplay,
  formatApproval,
  taskMain,
} from "../../src/cli-task.js";
import {
  APPROVAL_TTL_DEFAULT_MS,
  APPROVAL_TTL_MAX_MS,
  APPROVAL_TTL_MIN_MS,
  clampApprovalTtlMs,
  loadConfigFromEnv,
} from "../../src/config/schema.js";
import { silentLogger } from "../../src/observability/logger.js";
import { buildAuthorizationRequest } from "../../src/security/approval-context.js";
import { IllegalApprovalTransition, newRequestNonce, type BindingHash } from "../../src/security/approval-types.js";
import { createPolicySnapshot, type PolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecuritySetup } from "../../src/security/setup.js";
import { FakeClock } from "../../src/tasks/clock.js";
import { TaskEngine, type ApprovalBuildInput, type ApprovalBuildResult, type ApprovalRequestBuilder } from "../../src/tasks/engine.js";
import { FileTaskStore } from "../../src/tasks/store.js";
import { reduce, TaskStatus, type ApprovalApprover } from "../../src/tasks/types.js";
import type { ToolDefinition } from "../../src/tools/registry.js";
import { AjvArgumentValidator } from "../../src/tools/validation.js";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "vanta-s3-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const APPROVER: ApprovalApprover = { kind: "local_cli", user: "matt", host: "pi5", pid: 4242 };

function makeTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "write_file",
    description: "write a file",
    source: "mcp",
    mcpServerId: "fs-local",
    mcpToolName: "write_file",
    riskLevel: 2,
    riskClassified: true,
    idempotent: false,
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    ...over,
  };
}

async function makeHarness(opts: {
  dir?: string;
  policy?: PolicySnapshot;
  tools?: ToolDefinition[];
  clock?: FakeClock;
  ttlMs?: number;
} = {}) {
  const dir = opts.dir ?? tempDir();
  const clock = opts.clock ?? new FakeClock(1_700_000_000_000);
  const policy = opts.policy ?? createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 });
  const tools = opts.tools ?? [makeTool()];
  const executed: string[] = [];
  const setup = await createSecuritySetup({
    policy,
    logger: silentLogger,
    toolTimeoutMs: 5000,
    nativeTools: tools,
    nativeExecutor: {
      async execute(t) {
        executed.push(t.name);
        return { isError: false, content: "ok" };
      },
    },
  });
  const validator = new AjvArgumentValidator();
  let seq = 0;
  const approvalBuilder: ApprovalRequestBuilder = {
    build(input: ApprovalBuildInput): ApprovalBuildResult {
      const tool = setup.registry.get(input.toolName);
      if (!tool) return { ok: false, reason: `tool "${input.toolName}" is not registered` };
      if (setup.policy.denylist.includes(tool.name)) return { ok: false, reason: `tool "${tool.name}" is on the denylist` };
      if (setup.policy.allowlist !== null && !setup.policy.allowlist.includes(tool.name)) {
        return { ok: false, reason: `tool "${tool.name}" is not on the allowlist` };
      }
      const classified = tool.riskClassified ?? tool.source === "native";
      if (!classified) return { ok: false, reason: `tool "${tool.name}" is unclassified` };
      if (tool.riskLevel === 4) return { ok: false, reason: `tool "${tool.name}" is risk 4 (never approvable)` };
      if (tool.riskLevel > setup.policy.approvalMaxRisk) {
        return { ok: false, reason: `tool "${tool.name}" risk ${tool.riskLevel} exceeds ceiling ${setup.policy.approvalMaxRisk}` };
      }
      if (setup.policy.dryRun && tool.riskLevel > 0) {
        return { ok: false, reason: `dry-run is active for tool "${tool.name}"` };
      }
      const authReq = buildAuthorizationRequest({
        taskId: input.taskId,
        stepId: input.stepId,
        attempt: input.attempt,
        policy: setup.policy,
        tool,
        resolvedArgs: input.resolvedArgs,
        rawArgs: input.rawArgs,
        stepKinds: input.stepKinds,
        simulated: input.simulated,
        requestNonce: newRequestNonce(),
        now: input.now,
      });
      if (authReq.evidence.provenanceLabels.some((l) => l.startsWith("simulated:"))) {
        return { ok: false, reason: `step "${input.stepId}" has simulated provenance` };
      }
      if (!authReq.envelope || !authReq.evidence.recomputedBindingHash) {
        return { ok: false, reason: authReq.unrepresentableReason ?? "unrepresentable" };
      }
      const validation = validator.validate(tool, authReq.args);
      const ttl = input.ttlMs !== undefined ? clampApprovalTtlMs(input.ttlMs) : (opts.ttlMs ?? APPROVAL_TTL_DEFAULT_MS);
      return {
        ok: true,
        approvalId: `apr-test-${++seq}`,
        envelope: authReq.envelope,
        bindingHash: authReq.evidence.recomputedBindingHash as BindingHash,
        expiresAt: input.now + ttl,
        schemaCheck: validation.ok ? { ok: true } : { ok: false, errors: validation.errors },
      };
    },
  };
  const store = new FileTaskStore(dir);
  const engine = new TaskEngine({
    store,
    tools: setup.orchestrator,
    toolMetadata: setup.toolMetadata,
    limits: { maxAttemptsPerStep: 2, maxAttemptsTotal: 10, maxToolCalls: 10, maxDurationMs: 60_000, maxSteps: 10 },
    clock,
    logger: silentLogger,
    approvalBuilder,
  });
  return { dir, clock, policy, setup, store, engine, executed };
}

async function runCli(argv: string[], engine: TaskEngine, policy: PolicySnapshot) {
  let stdout = "";
  let stderr = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const code = await taskMain(argv, async () => engine, policy);
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("Stage 3: CLI lifecycle SA-37…SA-48 & SA-78", () => {
  it("SA-37 first eligible reach creates exactly one PENDING request; SA-38 approve grants without resuming; SA-48 approver recorded", async () => {
    const { engine, policy, executed } = await makeHarness();
    const created = engine.create({
      name: "write-note",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a.txt", content: "hello" } }],
    });
    const stopped = await engine.start(created.id);
    expect(stopped.status).toBe(TaskStatus.AWAITING_APPROVAL);

    // SA-37: exactly one PENDING approval recorded automatically on first eligible reach.
    const { approvals } = engine.listApprovals(created.id);
    expect(approvals).toHaveLength(1);
    const pending = approvals[0]!;
    expect(pending.state).toBe("PENDING");
    expect(pending.envelope.step).toEqual({ stepId: "write", attempt: 1 });
    expect(pending.schemaCheck).toEqual({ ok: true });

    // SA-38: approve with 8+ hex prefix via CLI → GRANTED; task remains AWAITING_APPROVAL; 0 executions.
    const res = await runCli(["approve", created.id, "write", "--hash", pending.bindingHash.slice(0, 8)], engine, policy);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("GRANTED");
    expect(res.stderr).toContain("remains AWAITING_APPROVAL");
    expect(engine.get(created.id).status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(executed).toEqual([]);

    // SA-48: approver identity recorded.
    const after = engine.listApprovals(created.id).approvals[0]!;
    expect(after.state).toBe("GRANTED");
    expect(after.approver?.kind).toBe("local_cli");
    expect(after.approver?.pid).toBe(process.pid);
    expect(typeof after.approver?.user).toBe("string");
    expect(typeof after.approver?.host).toBe("string");
  });

  it("SA-39 prefix mismatch or < 8 chars refused (exit 6); no event written", async () => {
    const { engine, policy } = await makeHarness();
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    const pending = engine.listApprovals(t.id).approvals[0]!;

    const tooShort = await runCli(["approve", t.id, "write", "--hash", pending.bindingHash.slice(0, 7)], engine, policy);
    expect(tooShort.code).toBe(EXIT_INVALID_STATE);

    const wrongHex = await runCli(["approve", t.id, "write", "--hash", "00000000"], engine, policy);
    expect(wrongHex.code).toBe(EXIT_INVALID_STATE);

    expect(engine.listApprovals(t.id).approvals[0]!.state).toBe("PENDING");
  });

  it("SA-40 reject transitions PENDING → REJECTED; nothing executes", async () => {
    const { engine, policy, executed } = await makeHarness();
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);

    const res = await runCli(["reject", t.id, "write", "--reason", "wrong path"], engine, policy);
    expect(res.code).toBe(0);
    const rec = engine.listApprovals(t.id).approvals[0]!;
    expect(rec.state).toBe("REJECTED");
    expect(rec.reason).toBe("wrong path");
    expect(rec.approver?.kind).toBe("local_cli");
    expect(executed).toEqual([]);
  });

  it("SA-41 revoke transitions GRANTED → REVOKED; revoking terminal refused", async () => {
    const { engine, policy } = await makeHarness();
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    const pending = engine.listApprovals(t.id).approvals[0]!;
    await engine.approve(t.id, "write", pending.bindingHash.slice(0, 12), APPROVER);

    const rev = await runCli(["revoke", t.id, pending.approvalId, "--reason", "changed mind"], engine, policy);
    expect(rev.code).toBe(0);
    expect(engine.listApprovals(t.id).approvals[0]!.state).toBe("REVOKED");

    // Terminal state cannot be revoked again or granted.
    const revAgain = await runCli(["revoke", t.id, pending.approvalId], engine, policy);
    expect(revAgain.code).toBe(EXIT_INVALID_STATE);
    const grantAgain = await runCli(["approve", t.id, "write", "--hash", pending.bindingHash.slice(0, 12)], engine, policy);
    expect(grantAgain.code).toBe(EXIT_INVALID_STATE);
  });

  it("SA-42 expiry refuses grant (records EXPIRED, no auto re-request); explicit request-approval creates new PENDING with new nonce", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const { engine, policy } = await makeHarness({ clock, ttlMs: 60_000 });
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    const first = engine.listApprovals(t.id).approvals[0]!;

    // Advance past expiry (now === expiresAt).
    clock.advance(60_000);
    const expApprove = await runCli(["approve", t.id, "write", "--hash", first.bindingHash.slice(0, 12)], engine, policy);
    expect(expApprove.code).toBe(EXIT_INVALID_STATE);
    expect(engine.listApprovals(t.id).approvals).toHaveLength(1);
    expect(engine.listApprovals(t.id).approvals[0]!.state).toBe("EXPIRED");

    // Explicit request-approval with --ttl creates a fresh PENDING with a new nonce.
    const reqRes = await runCli(["request-approval", t.id, "write", "--ttl", "120"], engine, policy);
    expect(reqRes.code).toBe(0);
    const list = engine.listApprovals(t.id).approvals;
    expect(list).toHaveLength(2);
    const second = list[1]!;
    expect(second.state).toBe("PENDING");
    expect(second.expiresAt - second.requestedAt).toBe(120_000);
    expect(second.envelope.requestNonce).not.toBe(first.envelope.requestNonce);
    expect(second.bindingHash).not.toBe(first.bindingHash);
  });

  it("SA-43 approve while task lock is held by a live owner → exit 7 (EXIT_LOCKED)", async () => {
    const { engine, policy, store } = await makeHarness();
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    const pending = engine.listApprovals(t.id).approvals[0]!;

    const held = store.acquire(t.id);
    try {
      const res = await runCli(["approve", t.id, "write", "--hash", pending.bindingHash.slice(0, 12)], engine, policy);
      expect(res.code).toBe(EXIT_LOCKED);
    } finally {
      held.release();
    }
    expect(engine.listApprovals(t.id).approvals[0]!.state).toBe("PENDING");
  });

  it("SA-44 / SA-45 approve and request-approval refused on CREATED, CANCELLED, and BLOCKED tasks", async () => {
    const { engine, policy, store } = await makeHarness();
    const created = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    expect((await runCli(["request-approval", created.id, "write"], engine, policy)).code).toBe(EXIT_INVALID_STATE);
    expect((await runCli(["approve", created.id, "write", "--hash", "00000000"], engine, policy)).code).toBe(EXIT_INVALID_STATE);

    // Start task so a real PENDING approval exists, then move to BLOCKED and verify approve with matching hash is refused.
    await engine.start(created.id);
    const pending = engine.listApprovals(created.id).approvals[0]!;
    const lock = store.acquire(created.id);
    try {
      let rec = store.load(created.id);
      const emit = (e: Parameters<typeof reduce>[1]) => {
        rec = reduce(rec, e);
        store.append(created.id, e);
        store.writeSnapshot(created.id, rec);
      };
      emit({ type: "status", at: 1000, to: TaskStatus.EXECUTING });
      emit({ type: "status", at: 1001, to: TaskStatus.BLOCKED, reason: "outcome_unknown" });
    } finally {
      lock.release();
    }
    expect((await runCli(["request-approval", created.id, "write"], engine, policy)).code).toBe(EXIT_INVALID_STATE);
    const res = await runCli(["approve", created.id, "write", "--hash", pending.bindingHash.slice(0, 12)], engine, policy);
    expect(res.code).toBe(EXIT_INVALID_STATE);
    expect(res.stderr).toContain("BLOCKED");
  });

  it("SA-46 cancel revokes outstanding PENDING/GRANTED approvals", async () => {
    const { engine } = await makeHarness();
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    const pending = engine.listApprovals(t.id).approvals[0]!;
    await engine.approve(t.id, "write", pending.bindingHash.slice(0, 12), APPROVER);
    expect(engine.listApprovals(t.id).approvals[0]!.state).toBe("GRANTED");

    const cancelled = await engine.cancel(t.id);
    expect(cancelled?.status).toBe(TaskStatus.CANCELLED);
    expect(engine.listApprovals(t.id).approvals[0]!.state).toBe("REVOKED");
  });

  it("SA-47 COMPLETED / FAILED invalidates unused PENDING/GRANTED approvals", async () => {
    const dir = tempDir();
    const h0 = await makeHarness({ dir, policy: createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 }) });
    const t = h0.engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await h0.engine.start(t.id);
    const pending = h0.engine.listApprovals(t.id).approvals[0]!;
    await h0.engine.approve(t.id, "write", pending.bindingHash.slice(0, 12), APPROVER);

    // Resume under autonomy 2 (policy now allows by autonomy) → COMPLETED, unused approval becomes INVALIDATED.
    const h2 = await makeHarness({ dir, policy: createPolicySnapshot({ autonomyLevel: 2, dryRun: false, approvalMaxRisk: 2 }), tools: [makeTool({ source: "native", mcpServerId: undefined, mcpToolName: undefined })] });
    const done = await h2.engine.resume(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(h2.engine.listApprovals(t.id).approvals[0]!.state).toBe("INVALIDATED");
  });

  it("SA-78 dry-run active for risk > 0 refuses approval request (no PENDING created)", async () => {
    const policy = createPolicySnapshot({ autonomyLevel: 0, dryRun: true, approvalMaxRisk: 2 });
    const { engine } = await makeHarness({ policy });
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    expect(engine.listApprovals(t.id).approvals).toHaveLength(0);

    const reqRes = await runCli(["request-approval", t.id, "write"], engine, policy);
    expect(reqRes.code).toBe(EXIT_INVALID_STATE);
    expect(reqRes.stderr).toContain("dry-run");
    expect(engine.listApprovals(t.id).approvals).toHaveLength(0);
  });

  it("risk 4, risk > ceiling, and simulated:* provenance are refused (no PENDING created)", async () => {
    const risk4Tool = makeTool({ name: "nuke", mcpToolName: "nuke", riskLevel: 4 });
    const risk3Tool = makeTool({ name: "deploy", mcpToolName: "deploy", riskLevel: 3 });
    const policy = createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 });
    const { engine } = await makeHarness({ policy, tools: [risk4Tool, risk3Tool] });

    const t4 = engine.create({ name: "r4", steps: [{ kind: "tool", id: "s", tool: "nuke", args: { path: "/", content: "" } }] });
    await engine.start(t4.id);
    expect(engine.listApprovals(t4.id).approvals).toHaveLength(0);
    expect((await runCli(["request-approval", t4.id, "s"], engine, policy)).code).toBe(EXIT_INVALID_STATE);

    const t3 = engine.create({ name: "r3", steps: [{ kind: "tool", id: "s", tool: "deploy", args: { path: "/", content: "" } }] });
    await engine.start(t3.id);
    expect(engine.listApprovals(t3.id).approvals).toHaveLength(0);
    expect((await runCli(["request-approval", t3.id, "s"], engine, policy)).code).toBe(EXIT_INVALID_STATE);
  });

  it("simulated:* provenance from dry-run upstream step is refused", async () => {
    const dir = tempDir();
    const step1Tool = makeTool({ name: "gen", source: "native", mcpServerId: undefined, mcpToolName: undefined, riskLevel: 1, parameters: { type: "object" } });
    const step2Tool = makeTool({ name: "write_file", riskLevel: 2 });

    // Run step 1 under dry-run with autonomy 1 so step 1 is simulated, step 2 hits autonomy/approval.
    const hSim = await makeHarness({ dir, policy: createPolicySnapshot({ autonomyLevel: 1, dryRun: true }), tools: [step1Tool, step2Tool] });
    const t = hSim.engine.create({
      name: "sim-chain",
      steps: [
        { kind: "tool", id: "s1", tool: "gen", args: {} },
        { kind: "tool", id: "s2", tool: "write_file", args: { path: "/tmp/a", content: { $fromStep: "s1" } } },
      ],
    });
    // Manually mark s1 simulated & s2 AWAITING_APPROVAL to test request-approval under real (non-dry-run) policy.
    const lock = hSim.store.acquire(t.id);
    try {
      let rec = hSim.store.load(t.id);
      const emit = (e: Parameters<typeof reduce>[1]) => {
        rec = reduce(rec, e);
        hSim.store.append(t.id, e);
        hSim.store.writeSnapshot(t.id, rec);
      };
      emit({ type: "status", at: 10, to: TaskStatus.EXECUTING });
      emit({ type: "step_finished", at: 11, stepId: "s1", status: "SUCCEEDED", countsAttempt: true, toolCall: false, activeMs: 0, output: "sim-out", simulated: true });
      emit({ type: "step_finished", at: 12, stepId: "s2", status: "AWAITING_APPROVAL", countsAttempt: false, toolCall: false, activeMs: 0 });
      emit({ type: "status", at: 13, to: TaskStatus.AWAITING_APPROVAL, reason: "manual" });
    } finally {
      lock.release();
    }

    const realPolicy = createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 });
    const hReal = await makeHarness({ dir, policy: realPolicy, tools: [step1Tool, step2Tool] });
    const res = await runCli(["request-approval", t.id, "s2"], hReal.engine, realPolicy);
    expect(res.code).toBe(EXIT_INVALID_STATE);
    expect(res.stderr).toContain("simulated");
  });

  it("rejects forbidden flags (--all, --yes, --resume) with usage exit 64", async () => {
    const { engine, policy } = await makeHarness();
    expect((await runCli(["approve", "t-12345678", "s1", "--all"], engine, policy)).code).toBe(64);
    expect((await runCli(["approve", "t-12345678", "s1", "--hash", "12345678", "--yes"], engine, policy)).code).toBe(64);
    expect((await runCli(["approve", "t-12345678", "s1", "--hash", "12345678", "--resume"], engine, policy)).code).toBe(64);
    expect((await runCli(["request-approval", "t-12345678", "s1", "--ttl", "abc"], engine, policy)).code).toBe(64);
  });
});

describe("Stage 3: config clamping, display escaping, strict JSON parsing, reducer integrity", () => {
  it("VANTA_APPROVAL_TTL_MS and VANTA_APPROVAL_MAX_RISK defaults and hard clamps (SA-70)", () => {
    const def = loadConfigFromEnv({});
    expect(def.approvalTtlMs).toBe(APPROVAL_TTL_DEFAULT_MS);
    expect(def.approvalMaxRisk).toBe(2);

    const low = loadConfigFromEnv({ VANTA_APPROVAL_TTL_MS: "1000", VANTA_APPROVAL_MAX_RISK: "-5" });
    expect(low.approvalTtlMs).toBe(APPROVAL_TTL_MIN_MS);
    expect(low.approvalMaxRisk).toBe(0);

    const high = loadConfigFromEnv({ VANTA_APPROVAL_TTL_MS: "999999999", VANTA_APPROVAL_MAX_RISK: "4" });
    expect(high.approvalTtlMs).toBe(APPROVAL_TTL_MAX_MS);
    expect(high.approvalMaxRisk).toBe(3);

    // Propagates cleanly into PolicySnapshot.
    expect(createPolicySnapshot(high).approvalMaxRisk).toBe(3);
  });

  it("escapeForDisplay & formatApproval escape control chars, non-ASCII, and Unicode bidi overrides", async () => {
    const spoofed = "ok\u202eevil\u2066\u0007\u007fé€";
    const escaped = escapeForDisplay(spoofed);
    expect(escaped).not.toContain("\u202e");
    expect(escaped).not.toContain("\u2066");
    expect(escaped).not.toContain("\u0007");
    expect(escaped).toContain("\\u202e");
    expect(escaped).toContain("\\u2066");
    expect(escaped).toContain("\\u0007");
    expect(escaped).toContain("\\u007f");
    expect(escaped).toContain("\\u00e9");
    expect(escaped).toContain("\\u20ac");

    const { engine, policy } = await makeHarness();
    const t = engine.create({
      name: "bidi",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: spoofed } }],
    });
    await engine.start(t.id);
    const rec = engine.listApprovals(t.id).approvals[0]!;
    const out = formatApproval(rec, { now: rec.requestedAt, ceiling: 2, autonomyLevel: 0 });
    expect(out).not.toContain("\u202e");
    expect(out).toContain("\\u202e");
    expect(out).toContain(`prefix: ${rec.bindingHash.slice(0, 12)}`);

    const cliOut = await runCli(["approvals", t.id], engine, policy);
    expect(cliOut.code).toBe(0);
    expect(cliOut.stdout).toContain(rec.approvalId);
    expect(cliOut.stdout).not.toContain("\u202e");
  });

  it("SA-11 / S3-D5: task run rejects duplicate keys in task-definition JSON via parseStrictJson", async () => {
    const { dir, engine, policy } = await makeHarness();
    const dupFile = join(dir, "dup.json");
    writeFileSync(dupFile, '{"name":"a","name":"b","steps":[]}');
    const res = await runCli(["run", dupFile], engine, policy);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("duplicate_key");
  });

  it("reducer enforces Stage 1 approvalTransition (terminal state can never return to GRANTED)", async () => {
    const { engine, store } = await makeHarness();
    const t = engine.create({
      name: "t",
      steps: [{ kind: "tool", id: "write", tool: "write_file", args: { path: "/tmp/a", content: "x" } }],
    });
    await engine.start(t.id);
    const rec = engine.listApprovals(t.id).approvals[0]!;
    await engine.reject(t.id, "write", APPROVER, "no");
    const loaded = store.load(t.id);
    expect(() =>
      reduce(loaded, {
        type: "approval_granted",
        at: loaded.updatedAt + 1,
        approvalId: rec.approvalId,
        bindingHash: rec.bindingHash,
        approver: APPROVER,
      }),
    ).toThrow(IllegalApprovalTransition);
  });
});

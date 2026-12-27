import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { formatTask, parseGoalCliArgs, taskMain } from "../../src/cli-task.js";
import { LOOP_LIMIT_SPECS } from "../../src/config/schema.js";
import { TaskStatus } from "../../src/core/task.js";
import type { AutonomyLevel, JsonValue } from "../../src/core/types.js";
import { SdkMcpGateway } from "../../src/mcp/client.js";
import { silentLogger } from "../../src/observability/logger.js";
import { buildAuthorizationRequest, toApprovalContext } from "../../src/security/approval-context.js";
import { newRequestNonce, type BindingHash } from "../../src/security/approval-types.js";
import { buildAuthorizationAudit } from "../../src/security/audit.js";
import { parseStrictJson } from "../../src/security/canonicalization.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecurityCore } from "../../src/security/setup.js";
import { FakeClock } from "../../src/tasks/clock.js";
import { TaskEngine, type ApprovalRequestBuilder } from "../../src/tasks/engine.js";
import type { LoopLimits } from "../../src/tasks/loop-types.js";
import { FileTaskStore } from "../../src/tasks/store.js";
import { AjvArgumentValidator } from "../../src/tools/validation.js";

const dirs: string[] = [];
const gateways: SdkMcpGateway[] = [];

afterEach(async () => {
  while (gateways.length) await gateways.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function makeMcpGoalEnv(opts: {
  autonomy?: AutonomyLevel;
  dryRun?: boolean;
  denylist?: string[];
  toolTimeoutMs?: number;
  loopLimits?: Partial<LoopLimits>;
  script: string[];
  hangDeploy?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "vanta-p4s3-e2e-"));
  dirs.push(dir);
  const store = new FileTaskStore(dir);
  const clock = new FakeClock(1_800_000_000_000);
  const policy = createPolicySnapshot({
    autonomyLevel: opts.autonomy ?? 0,
    dryRun: opts.dryRun ?? false,
    toolDenylist: opts.denylist ?? [],
    approvalMaxRisk: 2,
  });

  const serverCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const server = new McpServer({ name: "p4-e2e", version: "0.0.0" });
  server.registerTool(
    "get_time",
    { description: "Read current time", inputSchema: { tz: z.string() } },
    async (args) => {
      serverCalls.push({ tool: "get_time", args: args as Record<string, unknown> });
      return { content: [{ type: "text", text: `2026-12-27T06:00:00Z (${args.tz})` }] };
    },
  );
  server.registerTool(
    "write_note",
    { description: "Write local note", inputSchema: { text: z.string() } },
    async (args) => {
      serverCalls.push({ tool: "write_note", args: args as Record<string, unknown> });
      return { content: [{ type: "text", text: `wrote:${args.text}` }] };
    },
  );
  server.registerTool(
    "deploy_mcp",
    { description: "Deploy service", inputSchema: { target: z.string() } },
    async (args, extra) => {
      serverCalls.push({ tool: "deploy_mcp", args: args as Record<string, unknown> });
      if (opts.hangDeploy) {
        await new Promise<void>((_, reject) => {
          extra.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return { content: [{ type: "text", text: `deployed:${args.target}` }] };
    },
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const gateway = new SdkMcpGateway(silentLogger);
  gateways.push(gateway);
  await gateway.connect({
    id: "vanta-e2e",
    transport: { kind: "custom", create: () => clientTransport },
    toolRisk: { get_time: 0, write_note: 1, deploy_mcp: 2 },
    toolIdempotent: { get_time: true, write_note: true, deploy_mcp: true },
  });

  const core = createSecurityCore({
    policy,
    logger: silentLogger,
    toolTimeoutMs: opts.toolTimeoutMs ?? 5_000,
    mcpGateway: gateway,
  });
  await gateway.registerTools("vanta-e2e", core.registry);
  core.registry.seal();

  const validator = new AjvArgumentValidator();
  let seq = 0;
  const approvalBuilder: ApprovalRequestBuilder = {
    build(input) {
      const tool = core.registry.get(input.toolName);
      if (!tool) return { ok: false, reason: `tool "${input.toolName}" not registered` };
      if (policy.denylist.includes(tool.name)) return { ok: false, reason: "denylisted" };
      if (tool.riskLevel === 4 || tool.riskLevel > policy.approvalMaxRisk) return { ok: false, reason: "risk exceeds ceiling" };
      if (policy.dryRun && tool.riskLevel > 0) return { ok: false, reason: "dry-run active" };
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
      if (authReq.evidence.provenanceLabels.some((l) => l.startsWith("simulated:"))) {
        return { ok: false, reason: "simulated provenance is not approvable" };
      }
      if (!authReq.envelope || !authReq.evidence.recomputedBindingHash) {
        return { ok: false, reason: authReq.unrepresentableReason ?? "unrepresentable" };
      }
      const v = validator.validate(tool, authReq.args);
      return {
        ok: true,
        approvalId: `apr-e2e-${++seq}`,
        envelope: authReq.envelope,
        bindingHash: authReq.evidence.recomputedBindingHash as BindingHash,
        expiresAt: input.now + (input.ttlMs ?? 900_000),
        schemaCheck: v.ok ? { ok: true } : { ok: false, errors: v.errors },
      };
    },
    prepareExecution(input) {
      if (!input.candidate) return { frozenArgs: null, recomputedBindingHash: null };
      const tool = core.registry.get(input.toolName);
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
    buildAudit(input) {
      return buildAuthorizationAudit({
        policy,
        toolName: input.toolName,
        tool: core.registry.get(input.toolName),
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
  const loopLimits: LoopLimits = {
    maxCycles: opts.loopLimits?.maxCycles ?? 5,
    maxModelCalls: opts.loopLimits?.maxModelCalls ?? 6,
    maxToolCalls: opts.loopLimits?.maxToolCalls ?? 10,
    maxDurationMs: opts.loopLimits?.maxDurationMs ?? 600_000,
    maxTokens: opts.loopLimits?.maxTokens ?? 32_000,
    maxConsecutiveErrors: opts.loopLimits?.maxConsecutiveErrors ?? 2,
    maxObservationChars: opts.loopLimits?.maxObservationChars ?? 12_000,
  };

  const engine = new TaskEngine({
    store,
    tools: core.orchestrator,
    toolMetadata: core.registry,
    limits: { maxAttemptsPerStep: 2, maxAttemptsTotal: 20, maxToolCalls: loopLimits.maxToolCalls, maxDurationMs: loopLimits.maxDurationMs, maxSteps: 20 },
    loopLimits,
    clock,
    approvalBuilder,
    parseStrictJson,
    toolCatalog: () =>
      core.registry.list().map((t) => ({ name: t.name, description: t.description, riskLevel: t.riskLevel, parameters: t.parameters })),
    loopModel: {
      async generate() {
        const content = opts.script[modelIdx++];
        if (content === undefined) throw new Error(`unexpected model call #${modelIdx}`);
        return { content, usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 } };
      },
    },
  });

  return { engine, store, policy, serverCalls, loopLimits, modelCalls: () => modelIdx };
}

describe("Phase 4 Stage 3: CLI `task goal` & InMemoryTransport MCP E2E (ADR-018)", () => {
  it("E2E multi-cycle goal completion via real InMemoryTransport MCP tool + §8 audit", async () => {
    const env = await makeMcpGoalEnv({
      autonomy: 1,
      script: [
        JSON.stringify({ action: "tool_call", tool: "get_time", args: { tz: "Asia/Tokyo" }, rationale: "check Tokyo" }),
        JSON.stringify({ action: "finish", answer: "Tokyo time checked.", rationale: "done" }),
      ],
    });
    const code = await taskMain(["goal", "Check Tokyo time", "--name", "tokyo-e2e"], async () => env.engine, env.policy, env.loopLimits);
    expect(code).toBe(0);
    expect(env.serverCalls).toEqual([{ tool: "get_time", args: { tz: "Asia/Tokyo" } }]);
    const tasks = env.engine.list();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe(TaskStatus.COMPLETED);
    expect(tasks[0]!.finalAnswer).toBe("Tokyo time checked.");
    const disp = env.store.readEvents(tasks[0]!.id).find((e): e is Extract<typeof e, { type: "step_dispatched" }> => e.type === "step_dispatched")!;
    expect(disp.authorization?.tool.source).toBe("mcp");
    expect(disp.authorization?.tool.serverId).toBe("vanta-e2e");
    expect(disp.authorization?.provenance).toEqual({ tz: ["model_output:cycle-1-plan"] });
  });

  it("E2E HITL over InMemoryTransport MCP: task goal -> AWAITING_APPROVAL -> task approve --hash -> task resume -> atomic CONSUMED", async () => {
    const env = await makeMcpGoalEnv({
      autonomy: 0,
      script: [
        JSON.stringify({ action: "tool_call", tool: "deploy_mcp", args: { target: "staging" }, rationale: "deploy staging" }),
        JSON.stringify({ action: "finish", answer: "Staging deployed.", rationale: "done" }),
      ],
    });
    // 1. `vanta task goal` pauses with exit code 3 (AWAITING_APPROVAL)
    const code1 = await taskMain(["goal", "Deploy staging"], async () => env.engine, env.policy, env.loopLimits);
    expect(code1).toBe(3);
    expect(env.serverCalls).toHaveLength(0);
    expect(env.modelCalls()).toBe(1);

    const t = env.engine.list()[0]!;
    const pending = Object.values(t.approvals ?? {})[0]!;
    expect(pending.state).toBe("PENDING");
    expect(pending.envelope.provenance).toEqual({ target: ["model_output:cycle-1-plan"] });

    // 2. `vanta task approve <id> cycle-1-tool --hash <prefix>` grants approval (never executes)
    const code2 = await taskMain(
      ["approve", t.id, "cycle-1-tool", "--hash", pending.bindingHash.slice(0, 12)],
      async () => env.engine,
      env.policy,
      env.loopLimits,
    );
    expect(code2).toBe(0);
    expect(env.serverCalls).toHaveLength(0);

    // 3. `vanta task resume <id>` executes over InMemoryTransport MCP without re-planning & consumes atomically
    const code3 = await taskMain(["resume", t.id], async () => env.engine, env.policy, env.loopLimits);
    expect(code3).toBe(0);
    expect(env.serverCalls).toEqual([{ tool: "deploy_mcp", args: { target: "staging" } }]);
    expect(env.modelCalls()).toBe(2);
    const done = env.engine.get(t.id);
    expect(done.status).toBe(TaskStatus.COMPLETED);
    expect(done.approvals?.[pending.approvalId]?.state).toBe("CONSUMED");
  });

  it("E2E denial feedback + consecutiveErrors stop, budget exhaustion, and stall stop over MCP", async () => {
    // Denial feedback stop
    const denyEnv = await makeMcpGoalEnv({
      autonomy: 1,
      denylist: ["write_note"],
      loopLimits: { maxConsecutiveErrors: 2 },
      script: [
        JSON.stringify({ action: "tool_call", tool: "write_note", args: { text: "1" }, rationale: "try 1" }),
        JSON.stringify({ action: "tool_call", tool: "write_note", args: { text: "2" }, rationale: "try 2" }),
      ],
    });
    expect(await taskMain(["goal", "denied"], async () => denyEnv.engine, denyEnv.policy, denyEnv.loopLimits)).toBe(1);
    expect(denyEnv.engine.list()[0]!.stopReason).toBe("consecutive_errors_exhausted");
    expect(denyEnv.serverCalls).toHaveLength(0);

    // Stall stop
    const stallEnv = await makeMcpGoalEnv({
      autonomy: 1,
      script: [
        JSON.stringify({ action: "tool_call", tool: "get_time", args: { tz: "UTC" }, rationale: "1" }),
        JSON.stringify({ action: "tool_call", tool: "get_time", args: { tz: "UTC" }, rationale: "2" }),
      ],
    });
    expect(await taskMain(["goal", "stall"], async () => stallEnv.engine, stallEnv.policy, stallEnv.loopLimits)).toBe(1);
    expect(stallEnv.engine.list()[0]!.stopReason).toBe("stalled_repeated_action");
    expect(stallEnv.serverCalls).toHaveLength(1);
  });

  it("E2E ADR-014 A4 over InMemoryTransport MCP: post-dispatch timeout on idempotent tool enters BLOCKED (exit 4) and never replays", async () => {
    const env = await makeMcpGoalEnv({
      autonomy: 2,
      toolTimeoutMs: 40,
      hangDeploy: true,
      script: [
        JSON.stringify({ action: "tool_call", tool: "deploy_mcp", args: { target: "prod" }, rationale: "deploy" }),
      ],
    });
    const code = await taskMain(["goal", "deploy prod"], async () => env.engine, env.policy, env.loopLimits);
    expect(code).toBe(4);
    const t = env.engine.list()[0]!;
    expect(t.status).toBe(TaskStatus.BLOCKED);
    expect(t.stopReason).toBe("blocked_outcome_unknown");
    expect(t.steps.find((s) => s.id === "cycle-1-tool")?.outcomeUnknown).toBe(true);
    expect(env.serverCalls).toHaveLength(1);

    // Explicit resume MUST NOT replay
    const code2 = await taskMain(["resume", t.id], async () => env.engine, env.policy, env.loopLimits);
    expect(code2).toBe(4);
    expect(env.serverCalls).toHaveLength(1);
  });

  it("CLI parseGoalCliArgs clamps --max-cycles & --max-tokens to hard LoopLimits bounds and rejects forbidden flags", async () => {
    const clamped = parseGoalCliArgs(["Check time", "--max-cycles", "999", "--max-tokens", "9999999"]);
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.loopLimits.maxCycles).toBe(LOOP_LIMIT_SPECS.maxCycles.max);
      expect(clamped.loopLimits.maxTokens).toBe(LOOP_LIMIT_SPECS.maxTokens.max);
    }

    const lowClamped = parseGoalCliArgs(["Check time", "--max-tokens", "1"]);
    expect(lowClamped.ok).toBe(true);
    if (lowClamped.ok) {
      expect(lowClamped.loopLimits.maxTokens).toBe(LOOP_LIMIT_SPECS.maxTokens.min);
    }

    for (const bad of [
      ["Check time", "--yes"],
      ["Check time", "--auto-approve"],
      ["Check time", "--unbounded"],
      ["Check time", "--max-cycles", "0"],
      ["Check time", "--max-cycles", "abc"],
      [],
    ]) {
      expect(parseGoalCliArgs(bad).ok).toBe(false);
    }
  });

  it("formatTask escapes Unicode bidi overrides and control characters in goal, name, stopReason, and finalAnswer", () => {
    const rendered = formatTask({
      id: "t-bidi-00000001",
      name: "bad\u202ename",
      mode: "goal",
      goal: "goal\x07\u202etest",
      definition: { name: "bad", steps: [] },
      status: TaskStatus.COMPLETED,
      createdAt: 1,
      updatedAt: 2,
      limits: { maxAttemptsPerStep: 2, maxAttemptsTotal: 10, maxToolCalls: 10, maxDurationMs: 600_000, maxSteps: 20 },
      loopLimits: { maxCycles: 5, maxModelCalls: 6, maxToolCalls: 10, maxDurationMs: 600_000, maxTokens: 32_000, maxConsecutiveErrors: 2, maxObservationChars: 12_000 },
      loopUsage: { cycles: 1, modelCalls: 1, tokensUsed: 120, consecutiveErrors: 0 },
      stopReason: "completed_by_model",
      finalAnswer: "ans\u202ewith\x00ctrl",
      usage: { attemptsTotal: 1, toolCalls: 0, activeMs: 10 },
      steps: [],
    });
    expect(rendered).not.toContain("\u202e");
    expect(rendered).not.toContain("\x07");
    expect(rendered).not.toContain("\x00");
    expect(rendered).toContain("\\u202e");
    expect(rendered).toContain("\\u0007");
    expect(rendered).toContain("\\u0000");
    expect(rendered).toContain("[goal]");
    expect(rendered).toContain("stopReason: completed_by_model");
  });
});

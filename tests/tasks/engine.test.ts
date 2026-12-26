import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadTaskLimits } from "../../src/config/schema.js";
import { TaskStatus } from "../../src/core/task.js";
import { VantaRuntime } from "../../src/core/runtime.js";
import { createTimeServer, GET_TIME_TOOL } from "../../src/mcp/servers/time-server.js";
import { OllamaProvider } from "../../src/model/providers/ollama.js";
import { ModelError } from "../../src/model/types.js";
import { silentLogger } from "../../src/observability/logger.js";
import { FakeClock } from "../../src/tasks/clock.js";
import { TaskEngine, TaskEngineError } from "../../src/tasks/engine.js";
import { FileTaskStore } from "../../src/tasks/store.js";
import { createHarness, ScriptedModelProvider } from "../helpers/fakes.js";
import { DEFAULT_LIMITS, flush, hangUntilAbort, makeEnv, tmpDataDir } from "./helpers.js";

const tool = (id: string, name: string, args: Record<string, unknown> = {}) => ({ kind: "tool", id, tool: name, args });
const model = (id: string, prompt: string) => ({ kind: "model", id, prompt });
const def = (...steps: unknown[]) => ({ name: "t", steps });
const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await flush();
  if (!cond()) throw new Error("condition not reached");
};

describe("Task Engine: autonomy and approval (D2)", () => {
  it("T15 autonomy 0: first tool step → AWAITING_APPROVAL, persisted, zero tool calls, later steps not started", async () => {
    const env = makeEnv({ autonomy: 0 });
    const t = env.engine.create(def(tool("a", "read_a"), tool("b", "read_a")));
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(env.calls).toHaveLength(0);
    expect(r.steps.map((s) => s.status)).toEqual(["AWAITING_APPROVAL", "PENDING"]);
    expect(r.usage).toMatchObject({ attemptsTotal: 0, toolCalls: 0 });
    expect(new FileTaskStore(env.dir).load(t.id).status).toBe(TaskStatus.AWAITING_APPROVAL);
  });

  it("T16a resume at autonomy 0 stays AWAITING_APPROVAL with zero tool calls (re-checked, rejected, audited)", async () => {
    const env = makeEnv({ autonomy: 0 });
    const t = env.engine.create(def(tool("a", "read_a")));
    await env.engine.start(t.id);
    const again = makeEnv({ dir: env.dir, autonomy: 0, calls: env.calls });
    const spy = vi.spyOn(again.orchestrator, "authorize");
    for (let i = 0; i < 3; i++) expect((await again.engine.resume(t.id)).status).toBe(TaskStatus.AWAITING_APPROVAL);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(env.calls).toHaveLength(0);
    expect(again.store.readEvents(t.id).filter((e) => e.type === "resume_rejected")).toHaveLength(3);
    expect(again.engine.get(t.id).usage.attemptsTotal).toBe(0); // approval checks never exhaust limits
  });

  it("T16b resume after the current policy permits proceeds, with a re-check, and each step executes once", async () => {
    const env = makeEnv({ autonomy: 0 });
    const t = env.engine.create(def(tool("a", "read_a", { text: "1" }), tool("b", "read_a", { text: "2" })));
    await env.engine.start(t.id);
    const elevated = makeEnv({ dir: env.dir, autonomy: 1, calls: env.calls });
    const spy = vi.spyOn(elevated.orchestrator, "authorize");
    const r = await elevated.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3); // resume re-check + per-attempt checks
    expect(env.calls.map((c) => c.args.text)).toEqual(["1", "2"]);
  });

  it("T10a denied (unknown tool) fails without execution and without retry", async () => {
    const env = makeEnv({ autonomy: 4 });
    const r = await env.engine.start(env.engine.create(def(tool("a", "nope"))).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.statusReason).toMatch(/denied/);
    expect(env.calls).toHaveLength(0);
  });
});

describe("Task Engine: classification, retries, idempotency (D5, D6)", () => {
  it("T10b invalid_arguments and tool-reported errors are not retried", async () => {
    const env = makeEnv({ autonomy: 1, handlers: { read_a: () => ({ isError: true, content: "nope" }) } });
    const inv = await env.engine.start(env.engine.create(def(tool("a", "read_a", { bad: 1 }))).id);
    expect(inv.status).toBe(TaskStatus.FAILED);
    expect(inv.steps[0]!.lastResultStatus).toBe("invalid_arguments");
    expect(env.calls).toHaveLength(0);
    const rep = await env.engine.start(env.engine.create(def(tool("a", "read_a"))).id);
    expect(rep.status).toBe(TaskStatus.FAILED);
    expect(rep.steps[0]!.attempts).toBe(1);
    expect(env.calls).toHaveLength(1);
  });

  it("T11a (ADR-014 A4) timeout after dispatch on an explicitly idempotent tool → OUTCOME_UNKNOWN, BLOCKED, no retry", async () => {
    const env = makeEnv({ autonomy: 1, toolTimeoutMs: 20, handlers: { read_a: hangUntilAbort() } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_a"))).id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true, attempts: 1 });
    expect(env.calls).toHaveLength(1);
    expect(env.clock.sleeps).toEqual([]);
  });

  it("T11b timeout on a non-idempotent tool → OUTCOME_UNKNOWN, BLOCKED, no retry", async () => {
    const env = makeEnv({ autonomy: 1, toolTimeoutMs: 20, handlers: { write_x: hangUntilAbort() } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "write_x"))).id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(env.calls).toHaveLength(1);
  });

  it("T26 idempotency is NOT inferred from risk 0: undeclared risk-0 tool that times out → BLOCKED, no retry", async () => {
    const env = makeEnv({ autonomy: 1, toolTimeoutMs: 20, handlers: { read_b: hangUntilAbort() } });
    expect(env.registry.get("read_b")).toMatchObject({ riskLevel: 0 });
    expect(env.registry.get("read_b")?.idempotent).toBeUndefined();
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_b"))).id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.outcomeUnknown).toBe(true);
    expect(env.calls).toHaveLength(1);
  });

  it("T11c an executor exception on a non-idempotent tool is an unknown outcome, never success", async () => {
    const env = makeEnv({ autonomy: 1, handlers: { write_x: () => { throw new Error("transport reset"); } } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "write_x"))).id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.status).not.toBe("SUCCEEDED");
  });
});

describe("Task Engine: limits (D4), each enforced", () => {
  it("LIMIT-1 attempts per step (tool): exhausted → FAILED retries_exhausted", async () => {
    const env = makeEnv({ autonomy: 1, limits: { maxAttemptsPerStep: 2 }, preDispatchFail: { read_a: () => new Error("flaky pre-dispatch") } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_a"))).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.statusReason).toMatch(/retries_exhausted/);
    expect(env.calls).toHaveLength(2);
  });

  it("LIMIT-2 attempts per task: exhausted → FAILED budget_exceeded", async () => {
    const env = makeEnv({ autonomy: 1, limits: { maxAttemptsPerStep: 5, maxAttemptsTotal: 3 }, preDispatchFail: { read_a: () => new Error("flaky pre-dispatch") } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_a"))).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.statusReason).toBe("budget_exceeded: task attempts");
    expect(env.calls).toHaveLength(3);
  });

  it("LIMIT-3 tool calls per task: exhausted → FAILED budget_exceeded before the next call", async () => {
    const env = makeEnv({ autonomy: 1, limits: { maxToolCalls: 2 } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_a"), tool("b", "read_a"), tool("c", "read_a"))).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.statusReason).toBe("budget_exceeded: tool calls");
    expect(env.calls).toHaveLength(2);
    expect(r.steps[2]!.status).toBe("PENDING");
  });

  it("LIMIT-4a (ADR-014 A4) wall clock abort during a dispatched idempotent tool → BLOCKED (outcomeUnknown), counters persist", async () => {
    const clock = new FakeClock();
    const env = makeEnv({
      autonomy: 1,
      clock,
      limits: { maxDurationMs: 5000 },
      handlers: { read_a: (a, c) => { const p = hangUntilAbort()(a, c); clock.advance(6000); return p; } },
    });
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_a"), tool("b", "read_a"))).id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.outcomeUnknown).toBe(true);
    expect(env.calls[0]!.signal.aborted).toBe(true);
    expect(env.calls).toHaveLength(1);
    expect(new FileTaskStore(env.dir).load(r.id).usage.activeMs).toBeGreaterThanOrEqual(5000); // counters persist
  });

  it("LIMIT-4b wall clock abort during a non-idempotent step → BLOCKED (outcome unknown)", async () => {
    const clock = new FakeClock();
    const env = makeEnv({ autonomy: 1, clock, limits: { maxDurationMs: 5000 }, handlers: { write_x: (a, c) => { const p = hangUntilAbort()(a, c); clock.advance(6000); return p; } } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "write_x"))).id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.outcomeUnknown).toBe(true);
  });

  it("LIMIT-4c wall clock already spent → next attempt refused", async () => {
    const env = makeEnv({ autonomy: 1, limits: { maxDurationMs: 1000, maxAttemptsPerStep: 5 }, preDispatchFail: { read_a: () => new Error("flaky pre-dispatch") } });
    const r = await env.engine.start(env.engine.create(def(tool("a", "read_a"))).id);
    expect(r.status).toBe(TaskStatus.FAILED); // 1s backoff consumes the budget
    expect(r.statusReason).toBe("budget_exceeded: wall clock");
    expect(env.calls).toHaveLength(1);
  });

  it("T29 limits come from env with defaults, are clamped, and are snapshotted at creation", async () => {
    expect(loadTaskLimits({})).toEqual({ maxAttemptsPerStep: 2, maxAttemptsTotal: 10, maxToolCalls: 10, maxDurationMs: 600000, maxSteps: 20 });
    expect(
      loadTaskLimits({ VANTA_TASK_MAX_ATTEMPTS_PER_STEP: "99", VANTA_TASK_MAX_ATTEMPTS: "0", VANTA_TASK_MAX_TOOL_CALLS: "3", VANTA_TASK_MAX_DURATION_MS: "abc", VANTA_TASK_MAX_STEPS: "7" }),
    ).toEqual({ maxAttemptsPerStep: 5, maxAttemptsTotal: 1, maxToolCalls: 3, maxDurationMs: 600000, maxSteps: 7 });
    const env = makeEnv({ autonomy: 1, limits: { maxToolCalls: 1 } });
    const t = env.engine.create(def(tool("a", "read_a"), tool("b", "read_a")));
    const loose = makeEnv({ dir: env.dir, autonomy: 1, limits: { maxToolCalls: 50 }, calls: env.calls });
    const r = await loose.engine.start(t.id);
    expect(r.statusReason).toBe("budget_exceeded: tool calls");
    expect(env.calls).toHaveLength(1);
  });
});

describe("Task Engine: model steps (D3)", () => {
  it("T21 a model step is exactly one model call with tools disabled", async () => {
    const env = makeEnv({ autonomy: 4, modelScript: [{ content: "hello" }] });
    const r = await env.engine.start(env.engine.create(def(model("m", "say hello"))).id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    const m = env.model as ScriptedModelProvider;
    expect(m.requests).toHaveLength(1);
    expect(m.requests[0]!.tools ?? []).toEqual([]);
    expect(r.steps[0]!.output).toBe("hello");
  });

  it("T22 model output cannot add or alter steps, and proposed tool calls are not executed", async () => {
    const evil = JSON.stringify({ steps: [{ kind: "tool", id: "x", tool: "write_x", args: {} }] });
    const env = makeEnv({ autonomy: 4, modelScript: [{ content: evil, toolCalls: [{ id: "1", name: "write_x", arguments: {} }] }] });
    const t = env.engine.create(def(model("m", "plan")));
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(r.definition).toEqual(t.definition);
    expect(r.steps.map((s) => s.id)).toEqual(["m"]);
    expect(r.steps[0]!.output).toBe(evil);
    expect(env.calls).toHaveLength(0);
  });

  it("T23 model output is consumed by a later tool step via $fromStep", async () => {
    const env = makeEnv({ autonomy: 1, modelScript: [{ content: "  Asia/Tokyo\n" }] });
    const r = await env.engine.start(env.engine.create(def(model("pick", "tz?"), tool("use", "read_a", { text: { $fromStep: "pick" } }))).id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(env.calls[0]!.args).toEqual({ text: "Asia/Tokyo" });
  });

  it("T9/T24a transient UNAVAILABLE is retried within the per-step limit, then FAILED", async () => {
    const boom = () => { throw new ModelError("UNAVAILABLE", "down"); };
    const env = makeEnv({ autonomy: 0, modelScript: [boom, boom, boom] });
    const r = await env.engine.start(env.engine.create(def(model("m", "x"))).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.statusReason).toMatch(/retries_exhausted/);
    expect((env.model as ScriptedModelProvider).requests).toHaveLength(2);
    expect(env.clock.sleeps).toEqual([1000]);
  });

  it("T24b UNAVAILABLE then success completes; MODEL_NOT_FOUND is not retried", async () => {
    const env = makeEnv({ autonomy: 0, modelScript: [() => { throw new ModelError("UNAVAILABLE", "down"); }, { content: "ok" }] });
    expect((await env.engine.start(env.engine.create(def(model("m", "x"))).id)).status).toBe(TaskStatus.COMPLETED);
    const nf = makeEnv({ autonomy: 0, modelScript: [() => { throw new ModelError("MODEL_NOT_FOUND", "no"); }, { content: "x" }] });
    const r = await nf.engine.start(nf.engine.create(def(model("m", "x"))).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect((nf.model as ScriptedModelProvider).requests).toHaveLength(1);
  });

  it("T18 multi-step happy path: get_time(UTC) → get_time(Asia/Tokyo) → model sees both → COMPLETED", async () => {
    const h = createHarness({ policy: { autonomyLevel: 1 } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createTimeServer().connect(st);
    await h.gateway.connect({ id: "vanta-time", transport: { kind: "custom", create: () => ct }, toolRisk: { [GET_TIME_TOOL]: 0 }, toolIdempotent: { [GET_TIME_TOOL]: true } });
    await h.gateway.registerTools("vanta-time", h.registry);
    expect(h.registry.get(GET_TIME_TOOL)?.idempotent).toBe(true);
    const m = new ScriptedModelProvider([
      (req) => {
        const last = req.messages[req.messages.length - 1]!.content;
        expect(last).toContain("UTC");
        expect(last).toContain("Asia/Tokyo");
        return { content: "Both times noted." };
      },
    ]);
    const engine = new TaskEngine({
      store: new FileTaskStore(tmpDataDir()),
      tools: h.orchestrator,
      toolMetadata: h.registry,
      model: new VantaRuntime({ model: m, registry: h.registry, orchestrator: h.orchestrator, logger: silentLogger }),
      limits: DEFAULT_LIMITS,
      clock: new FakeClock(),
    });
    const t = engine.create(def(tool("utc", GET_TIME_TOOL, { timezone: "UTC" }), tool("tokyo", GET_TIME_TOOL, { timezone: "Asia/Tokyo" }), model("sum", "Summarize")));
    const r = await engine.start(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(r.usage.toolCalls).toBe(2);
    expect(r.steps[2]!.output).toBe("Both times noted.");
    await h.gateway.close();
  });
});

describe("Task Engine: cancellation (D5)", () => {
  it("T13/T25a abort reaches the model fetch signal; model step cancel → CANCELLED (clean)", async () => {
    let fetchSignal: AbortSignal | undefined;
    const provider = new OllamaProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "fake",
      fetch: (_u, init) =>
        new Promise((_, reject) => {
          fetchSignal = init?.signal ?? undefined;
          fetchSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    const env = makeEnv({ autonomy: 0, model: provider });
    const t = env.engine.create(def(model("m", "x"), tool("b", "read_a")));
    const p = env.engine.start(t.id);
    await waitFor(() => fetchSignal !== undefined);
    await env.engine.cancel(t.id);
    const r = await p;
    expect(fetchSignal!.aborted).toBe(true);
    expect(r.status).toBe(TaskStatus.CANCELLED);
    expect(r.steps.some((s) => s.outcomeUnknown)).toBe(false);
    expect(env.calls).toHaveLength(0);
  });

  it("T13/T25b (ADR-014 A4) abort reaches the MCP server handler; dispatched idempotent MCP tool cancel → BLOCKED (outcomeUnknown)", async () => {
    const h = createHarness({ policy: { autonomyLevel: 1 } });
    let serverSignal: AbortSignal | undefined;
    const server = new McpServer({ name: "wait", version: "0.0.0" });
    server.registerTool("wait", { description: "waits", inputSchema: { n: z.number().optional() } }, async (_a, extra) => {
      serverSignal = extra.signal;
      await new Promise((r) => extra.signal.addEventListener("abort", r));
      return { content: [{ type: "text", text: "late" }] };
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await h.gateway.connect({ id: "w", transport: { kind: "custom", create: () => ct }, toolRisk: { wait: 0 }, toolIdempotent: { wait: true } });
    await h.gateway.registerTools("w", h.registry);
    const engine = new TaskEngine({ store: new FileTaskStore(tmpDataDir()), tools: h.orchestrator, toolMetadata: h.registry, limits: DEFAULT_LIMITS, clock: new FakeClock() });
    const t = engine.create(def(tool("a", "wait")));
    const p = engine.start(t.id);
    await waitFor(() => serverSignal !== undefined);
    await engine.cancel(t.id);
    const r = await p;
    await waitFor(() => serverSignal!.aborted);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    await h.gateway.close();
  });

  it("T14 cancel during a non-idempotent tool → BLOCKED, outcomeUnknown, never SUCCEEDED; T28 BLOCKED cannot be cancelled or resumed", async () => {
    let started = false;
    const env = makeEnv({ autonomy: 1, handlers: { write_x: hangUntilAbort(() => (started = true)) } });
    const t = env.engine.create(def(tool("a", "write_x"), tool("b", "read_a")));
    const p = env.engine.start(t.id);
    await waitFor(() => started);
    await env.engine.cancel(t.id);
    const r = await p;
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(env.calls[0]!.signal.aborted).toBe(true);
    await expect(env.engine.cancel(t.id)).rejects.toThrow(TaskEngineError);
    expect((await env.engine.resume(t.id)).status).toBe(TaskStatus.BLOCKED);
    expect(env.calls).toHaveLength(1);
  });

  it("T25c cancel between attempts (during backoff) and of a non-running task → CANCELLED", async () => {
    const clock = new FakeClock();
    const env = makeEnv({ autonomy: 1, clock, preDispatchFail: { read_a: () => new Error("flaky pre-dispatch") } });
    const t = env.engine.create(def(tool("a", "read_a")));
    const origSleep = clock.sleep.bind(clock);
    clock.sleep = async (ms, signal) => {
      await env.engine.cancel(t.id);
      return origSleep(ms, signal);
    };
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.CANCELLED);
    expect(env.calls).toHaveLength(1);
    const idle = makeEnv({ autonomy: 0 });
    const w = idle.engine.create(def(tool("a", "read_a")));
    await idle.engine.start(w.id);
    expect((await idle.engine.cancel(w.id))?.status).toBe(TaskStatus.CANCELLED);
  });

  it("T20 pause takes effect at the step boundary; resume continues from the next step", async () => {
    let engine: TaskEngine | undefined;
    let id = "";
    const env = makeEnv({
      autonomy: 1,
      handlers: { read_a: (args) => { if (args.text === "a") engine!.pause(id); return { isError: false, content: "ok" }; } },
    });
    engine = env.engine;
    id = env.engine.create(def(tool("a", "read_a", { text: "a" }), tool("b", "read_a", { text: "b" }))).id;
    const r = await env.engine.start(id);
    expect(r.status).toBe(TaskStatus.PAUSED);
    expect(r.steps.map((s) => s.status)).toEqual(["SUCCEEDED", "PENDING"]);
    expect((await env.engine.resume(id)).status).toBe(TaskStatus.COMPLETED);
    expect(env.calls.map((c) => c.args.text)).toEqual(["a", "b"]);
  });
});

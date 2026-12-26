import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TaskStatus } from "../../src/core/task.js";
import { FakeClock } from "../../src/tasks/clock.js";
import { TaskEngine } from "../../src/tasks/engine.js";
import { FileTaskStore } from "../../src/tasks/store.js";
import { createHarness } from "../helpers/fakes.js";
import { DEFAULT_LIMITS, hangUntilAbort, makeEnv, tmpDataDir } from "./helpers.js";

const one = (tool: string, args: Record<string, unknown> = {}) => ({ name: "o", steps: [{ kind: "tool", id: "s", tool, args }] });

/** MCP server whose tools are NON-idempotent (no toolIdempotent declared). */
async function mcpEnv(opts: { timeoutMs?: number; dropAfterSend?: boolean } = {}) {
  const h = createHarness({ policy: { autonomyLevel: 1 }, timeoutMs: opts.timeoutMs ?? 2000 });
  const server = new McpServer({ name: "side-effects", version: "0.0.0" });
  let handled = 0;
  server.registerTool("hang", { description: "never answers", inputSchema: {} }, async (_a, extra) => {
    handled++;
    await new Promise((r) => extra.signal.addEventListener("abort", r));
    return { content: [{ type: "text", text: "late" }] };
  });
  server.registerTool("refuse", { description: "answers isError", inputSchema: {} }, async () => {
    handled++;
    return { isError: true, content: [{ type: "text", text: "quota exceeded" }] };
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  if (opts.dropAfterSend) {
    const send = ct.send.bind(ct);
    ct.send = async (msg, o) => {
      await send(msg, o);
      if ("method" in msg && msg.method === "tools/call") setTimeout(() => void ct.close(), 5); // link drops after the request left
    };
  }
  await server.connect(st);
  await h.gateway.connect({ id: "fx", transport: { kind: "custom", create: () => ct }, toolRisk: { hang: 1, refuse: 1 } });
  await h.gateway.registerTools("fx", h.registry);
  // Registered but its server was never connected → fails BEFORE dispatch.
  h.registry.register({ name: "ghost", description: "g", parameters: { type: "object" }, riskLevel: 1, riskClassified: true, source: "mcp", mcpServerId: "ghost-server" });
  const store = new FileTaskStore(tmpDataDir());
  const engine = new TaskEngine({ store, tools: h.orchestrator, toolMetadata: h.registry, limits: DEFAULT_LIMITS, clock: new FakeClock() });
  return { h, engine, store, handled: () => handled };
}

const dispatchedEvents = (store: FileTaskStore, id: string) => store.readEvents(id).filter((e) => e.type === "step_dispatched").length;

describe("outcomeUnknown: known vs unknown (addendum 2026-10-07)", () => {
  it("OU-1 invalid_arguments on a non-idempotent tool is a known failure (not BLOCKED, no outcomeUnknown)", async () => {
    const env = makeEnv({ autonomy: 1 });
    const r = await env.engine.start(env.engine.create(one("write_x", { bad: 1 })).id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.steps[0]!.outcomeUnknown).toBeUndefined();
    expect(env.calls).toHaveLength(0);
  });

  it("OU-2 denied and approval_required are known outcomes, never unknown", async () => {
    const env = makeEnv({ autonomy: 1 });
    const d = await env.engine.start(env.engine.create(one("write_y")).id); // risk 3 > autonomy 1
    expect(d.status).toBe(TaskStatus.FAILED);
    expect(d.statusReason).toMatch(/risk_exceeds_autonomy|denied/);
    const z0 = makeEnv({ dir: env.dir, autonomy: 0 });
    const a = await z0.engine.start(z0.engine.create(one("write_x")).id);
    expect(a.status).toBe(TaskStatus.AWAITING_APPROVAL);
    for (const r of [d, a]) expect(r.steps[0]!.outcomeUnknown).toBeUndefined();
    expect(env.calls).toHaveLength(0);
  });

  it("OU-3 pre-dispatch failure (MCP server not connected) is known: FAILED, not BLOCKED, no dispatch checkpoint", async () => {
    const m = await mcpEnv();
    const t = m.engine.create(one("ghost"));
    const r = await m.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.steps[0]!.outcomeUnknown).toBeUndefined();
    expect(r.steps[0]!.error).toMatch(/not dispatched.*not connected/);
    expect(dispatchedEvents(m.store, t.id)).toBe(0);
    await m.h.gateway.close();
  });

  it("OU-4 timeout AFTER dispatch on a non-idempotent MCP tool → BLOCKED + outcomeUnknown", async () => {
    const m = await mcpEnv({ timeoutMs: 50 });
    const t = m.engine.create(one("hang"));
    const r = await m.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(dispatchedEvents(m.store, t.id)).toBe(1);
    expect(m.handled()).toBe(1); // the request really reached the server
    await m.h.gateway.close();
  });

  it("OU-5 transport drop after the request was sent → BLOCKED + outcomeUnknown", async () => {
    const m = await mcpEnv({ dropAfterSend: true });
    const t = m.engine.create(one("hang"));
    const r = await m.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.outcomeUnknown).toBe(true);
    expect(r.steps[0]!.lastResultStatus).toBe("tool_error");
    await m.h.gateway.close();
  });

  it("OU-6 MCP isError response (a response was received) is a known failure, not retried", async () => {
    const m = await mcpEnv();
    const t = m.engine.create(one("refuse"));
    const r = await m.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.steps[0]!.outcomeUnknown).toBeUndefined();
    expect(m.handled()).toBe(1);
    await m.h.gateway.close();
  });

  it("OU-7 crash after intent but BEFORE dispatch → recoverable (PAUSED → resumes), never BLOCKED", async () => {
    const env = makeEnv({ autonomy: 1 });
    const t = env.engine.create(one("write_x"));
    env.store.append(t.id, { type: "status", at: 1, to: TaskStatus.EXECUTING });
    env.store.append(t.id, { type: "step_started", at: 2, stepId: "s", attempt: 1, idempotent: false });
    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.COMPLETED);
    expect(env.store.readEvents(t.id).some((e) => e.type === "status" && e.to === TaskStatus.BLOCKED)).toBe(false);
    expect(env.calls).toHaveLength(1);
  });

  it("OU-8 crash AFTER dispatch → BLOCKED + outcomeUnknown, zero re-execution", async () => {
    const env = makeEnv({ autonomy: 4 });
    const t = env.engine.create(one("write_x"));
    env.store.append(t.id, { type: "status", at: 1, to: TaskStatus.EXECUTING });
    env.store.append(t.id, { type: "step_started", at: 2, stepId: "s", attempt: 1, idempotent: false });
    env.store.append(t.id, { type: "step_dispatched", at: 3, stepId: "s", attempt: 1 });
    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.outcomeUnknown).toBe(true);
    expect(env.calls).toHaveLength(0);
    expect((await env.engine.resume(t.id)).status).toBe(TaskStatus.BLOCKED);
    expect(env.calls).toHaveLength(0);
  });

  it("OU-9 the dispatch checkpoint is durable BEFORE send: if it cannot be written, the tool is not called", async () => {
    const env = makeEnv({ autonomy: 1, limits: { maxAttemptsPerStep: 1 } });
    const t = env.engine.create(one("write_x"));
    const append = env.store.append.bind(env.store);
    env.store.append = (id, e) => {
      if (e.type === "step_dispatched") throw new Error("disk full");
      append(id, e);
    };
    const r = await env.engine.start(t.id);
    expect(env.calls).toHaveLength(0);
    expect(r.status).toBe(TaskStatus.FAILED);
    expect(r.steps[0]!.outcomeUnknown).toBeUndefined();
  });

  it("OU-10 (ADR-014 A4) timeout AFTER dispatch on an idempotent tool → BLOCKED + outcomeUnknown", async () => {
    const env = makeEnv({ autonomy: 1, toolTimeoutMs: 25, handlers: { read_a: hangUntilAbort() } });
    const t = env.engine.create(one("read_a"));
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(dispatchedEvents(env.store, t.id)).toBe(1);
    expect(env.calls).toHaveLength(1);
  });

  it("OU-11 (ADR-014 A4) exception AFTER dispatch on an idempotent tool → BLOCKED + outcomeUnknown", async () => {
    const env = makeEnv({ autonomy: 1, handlers: { read_a: () => { throw new Error("transport drop"); } } });
    const t = env.engine.create(one("read_a"));
    const r = await env.engine.start(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]).toMatchObject({ status: "OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(env.calls).toHaveLength(1);
  });

  it("OU-12 (ADR-014 A4) crash AFTER dispatch on an idempotent tool → BLOCKED + outcomeUnknown, zero re-execution", async () => {
    const env = makeEnv({ autonomy: 4 });
    const t = env.engine.create(one("read_a"));
    env.store.append(t.id, { type: "status", at: 1, to: TaskStatus.EXECUTING });
    env.store.append(t.id, { type: "step_started", at: 2, stepId: "s", attempt: 1, idempotent: true });
    env.store.append(t.id, { type: "step_dispatched", at: 3, stepId: "s", attempt: 1 });
    const r = await env.engine.resume(t.id);
    expect(r.status).toBe(TaskStatus.BLOCKED);
    expect(r.steps[0]!.outcomeUnknown).toBe(true);
    expect(env.calls).toHaveLength(0);
  });
});

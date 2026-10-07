import { afterEach, describe, expect, it, vi } from "vitest";
import { VantaRuntime } from "../src/core/runtime.js";
import { OllamaProvider, type FetchLike } from "../src/model/providers/ollama.js";
import { createTimeServer, GET_TIME_TOOL, TIME_SERVER_ID } from "../src/mcp/servers/time-server.js";
import type { ToolExecutor } from "../src/tools/orchestrator.js";
import { createFaultyServer } from "./fixtures/faulty-server.js";
import { connectInMemory, createHarness, ScriptedModelProvider, type Harness } from "./helpers/fakes.js";

/**
 * TEST-ONLY explicit elevation. Production default is autonomy 0 (every tool
 * call needs manual confirmation). Tests that need a tool to actually run set
 * autonomy 1 here, which permits classified risk-0/1 tools (ADR-012).
 */
const ELEVATED = { policy: { autonomyLevel: 1 as const } };

const call = (name: string, args: unknown, id = "c1") => ({ id, name, arguments: args as never });

async function withTimeServer(h: Harness) {
  await connectInMemory(h.gateway, TIME_SERVER_ID, createTimeServer(), { [GET_TIME_TOOL]: 0 });
  await h.gateway.registerTools(TIME_SERVER_ID, h.registry);
}

describe("Phase 1 runtime + tools", () => {
  let h: Harness;
  afterEach(async () => {
    await h?.gateway.close();
  });

  it("[A] plain model response with no tools (fake provider; core has no Ollama dependency)", async () => {
    h = createHarness();
    const model = new ScriptedModelProvider([{ content: "Hi Matthew." }]);
    const runtime = new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator, logger: h.logger });
    const res = await runtime.runTurn("hello");
    expect(res.response).toBe("Hi Matthew.");
    expect(res.modelCalls).toBe(1);
    expect(res.toolCalls).toEqual([]);
    expect(model.requests[0]!.tools).toBeUndefined();
  });

  it("[3] authorized tool execution: model selects get_time → executes → result fed back → final answer", async () => {
    h = createHarness(ELEVATED); // explicit elevation (test-only)
    await withTimeServer(h);
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: [call(GET_TIME_TOOL, { timezone: "UTC" })] },
      (req) => {
        const toolMsg = req.messages.find((m) => m.role === "tool")!;
        const payload = JSON.parse(toolMsg.content);
        const iso = JSON.parse(payload.output).iso as string;
        return { content: `The UTC time is ${iso}.` };
      },
    ]);
    const runtime = new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator, logger: h.logger });
    const res = await runtime.runTurn("What time is it in UTC?");

    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ status: "success", executed: true, ok: true, permission: { kind: "allow" } });
    expect(res.modelCalls).toBe(2);
    expect(res.response).toMatch(/^The UTC time is \d{4}-\d{2}-\d{2}T/);

    // First call advertised the tool; second call had NO tools (bounded round).
    expect(model.requests[0]!.tools?.map((t) => t.name)).toEqual([GET_TIME_TOOL]);
    expect(model.requests[1]!.tools).toBeUndefined();
    const toolMsg = model.requests[1]!.messages.find((m) => m.role === "tool")!;
    expect(toolMsg).toMatchObject({ name: GET_TIME_TOOL, toolCallId: "c1" });

    const log = h.logs.find((l) => l.event === "tool.invocation")!;
    expect(log).toMatchObject({ tool: GET_TIME_TOOL, permissionDecision: "allow", status: "success" });
    expect(typeof log.latencyMs).toBe("number");
    expect(log.sessionId).toBe(res.sessionId);
    expect(log.turnId).toBe(res.turnId);
    expect(log.model).toBe("fake:scripted");
  });

  it("[3b] full slice through OllamaProvider wire format (mocked fetch)", async () => {
    h = createHarness(ELEVATED); // explicit elevation (test-only)
    await withTimeServer(h);
    const replies = [
      { message: { role: "assistant", content: "", tool_calls: [{ function: { name: GET_TIME_TOOL, arguments: { timezone: "Asia/Tokyo" } } }] }, done: true },
      { message: { role: "assistant", content: "It is evening in Tokyo." }, done: true },
    ];
    const fetchMock = vi.fn<FetchLike>(async () => new Response(JSON.stringify(replies.shift())));
    const model = new OllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "llama3.2", fetch: fetchMock });
    const runtime = new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator });
    const res = await runtime.runTurn("Time in Tokyo?");
    expect(res.response).toBe("It is evening in Tokyo.");
    expect(res.toolCalls[0]!.status).toBe("success");
    const second = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body));
    expect(second.tools).toBeUndefined();
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_name: GET_TIME_TOOL });
  });

  it("[4] denied tool: not on allowlist → NOT executed, reason recorded and returned to the model", async () => {
    h = createHarness({ policy: { autonomyLevel: 1, allowlist: ["some_other_tool"] } }); // elevated, yet allowlist denies
    await withTimeServer(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: [call(GET_TIME_TOOL, {})] },
      { content: "I wasn't permitted to check the clock." },
    ]);
    const runtime = new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator, logger: h.logger });
    const res = await runtime.runTurn("time?");

    expect(execSpy).not.toHaveBeenCalled();
    expect(res.toolCalls[0]).toMatchObject({ status: "denied", executed: false, permission: { kind: "deny", rule: "not_in_allowlist" } });
    const fed = JSON.parse(model.requests[1]!.messages.find((m) => m.role === "tool")!.content);
    expect(fed).toMatchObject({ status: "denied", permissionReason: expect.stringContaining("allowlist") });
    expect(res.response).toContain("wasn't permitted");
    expect(h.logs.find((l) => l.event === "tool.invocation")).toMatchObject({ level: "warn", permissionDecision: "deny" });
  });

  it("[4b] unclassified MCP tool → DENIED (unclassified_tool), NOT executed", async () => {
    h = createHarness(ELEVATED);
    await connectInMemory(h.gateway, "faulty", createFaultyServer(), {}); // unclassified → LEVEL 4
    await h.gateway.registerTools("faulty", h.registry);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: [call("write_file", { path: "/etc/passwd" })] },
      { content: "Needs approval." },
    ]);
    const runtime = new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator });
    const res = await runtime.runTurn("write a file");
    expect(execSpy).not.toHaveBeenCalled();
    expect(res.toolCalls[0]).toMatchObject({ status: "denied", executed: false, permission: { rule: "unclassified_tool" } });
  });

  it("[4c] model cannot self-authorize: unknown tool name is DENIED without execution", async () => {
    h = createHarness();
    await withTimeServer(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: [call("rm_rf", { approved: true, autonomy: 4 })] },
      { content: "ok" },
    ]);
    const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("x");
    expect(execSpy).not.toHaveBeenCalled();
    expect(res.toolCalls[0]).toMatchObject({ status: "denied", permission: { rule: "unknown_tool" } });
  });

  it("[5] malformed tool arguments → schema validation fails, tool NOT executed, structured error", async () => {
    h = createHarness(ELEVATED); // explicit elevation (test-only)
    await withTimeServer(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const model = new ScriptedModelProvider([
      {
        content: "",
        toolCalls: [call(GET_TIME_TOOL, { timezone: 42 }, "c1"), call(GET_TIME_TOOL, "not-json{", "c2")],
      },
      { content: "Bad arguments." },
    ]);
    const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator, logger: h.logger }).runTurn("x");

    expect(execSpy).not.toHaveBeenCalled();
    expect(res.toolCalls.map((t) => t.status)).toEqual(["invalid_arguments", "invalid_arguments"]);
    expect(res.toolCalls[0]!.validationErrors?.join(" ")).toMatch(/timezone.*string/);
    expect(res.toolCalls[1]!.validationErrors).toEqual(["arguments must be a JSON object"]);
    const fed = model.requests[1]!.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
    expect(fed[0]).toMatchObject({ status: "invalid_arguments", validationErrors: expect.any(Array) });
    expect(res.response).toBe("Bad arguments.");
  });

  describe("[6] tool failure handling", () => {
    it("MCP isError (invalid timezone) → tool_error, runtime still answers", async () => {
      h = createHarness(ELEVATED); // explicit elevation (test-only)
      await withTimeServer(h);
      const model = new ScriptedModelProvider([
        { content: "", toolCalls: [call(GET_TIME_TOOL, { timezone: "Not/A_Zone" })] },
        { content: "That timezone is invalid." },
      ]);
      const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("x");
      expect(res.toolCalls[0]).toMatchObject({ status: "tool_error", executed: true, ok: false });
      expect(res.toolCalls[0]!.error).toContain("Invalid timezone");
      expect(res.response).toBe("That timezone is invalid.");
    });

    it("tool handler throws inside MCP server → tool_error, no crash", async () => {
      h = createHarness(ELEVATED); // explicit elevation (test-only)
      await connectInMemory(h.gateway, "faulty", createFaultyServer(), { explode: 0, slow: 0 });
      await h.gateway.registerTools("faulty", h.registry);
      const model = new ScriptedModelProvider([{ content: "", toolCalls: [call("explode", {})] }, { content: "It failed." }]);
      const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("x");
      expect(res.toolCalls[0]!.status).toBe("tool_error");
      expect(res.toolCalls[0]!.error).toContain("kaboom");
      expect(res.response).toBe("It failed.");
    });

    it("executor throws (native) → tool_error, no crash", async () => {
      const throwing: ToolExecutor = { execute: async () => { throw new Error("native exploded"); } };
      h = createHarness({ ...ELEVATED, native: throwing }); // explicit elevation (test-only)
      h.registry.register({ name: "native_ro", description: "x", parameters: { type: "object" }, riskLevel: 0, source: "native" });
      const model = new ScriptedModelProvider([{ content: "", toolCalls: [call("native_ro", {})] }, { content: "done" }]);
      const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("x");
      expect(res.toolCalls[0]).toMatchObject({ status: "tool_error", error: "native exploded" });
      expect(res.response).toBe("done");
    });

    it("timeout → status timeout, runtime answers", async () => {
      h = createHarness({ ...ELEVATED, timeoutMs: 100 }); // explicit elevation (test-only)
      await connectInMemory(h.gateway, "faulty", createFaultyServer(), { slow: 0 });
      await h.gateway.registerTools("faulty", h.registry);
      const model = new ScriptedModelProvider([{ content: "", toolCalls: [call("slow", { ms: 3_000 })] }, { content: "" }]);
      const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("x");
      expect(res.toolCalls[0]).toMatchObject({ status: "timeout", ok: false });
      expect(res.toolCalls[0]!.latencyMs).toBeLessThan(2_000);
      // Empty final model text → deterministic fallback summary.
      expect(res.response).toContain("slow: timeout");
    });
  });

  it("enforces the hard cap: at most 3 tool calls per turn, extras skipped, max 2 model calls", async () => {
    h = createHarness(ELEVATED); // explicit elevation (test-only)
    await withTimeServer(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const calls = [0, 1, 2, 3, 4].map((i) => call(GET_TIME_TOOL, { timezone: "UTC" }, `c${i}`));
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: calls },
      { content: "final", toolCalls: [call(GET_TIME_TOOL, {}, "again")] }, // ignored: no 2nd round
    ]);
    const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator, maxToolCallsPerTurn: 99 }).runTurn("x");
    expect(execSpy).toHaveBeenCalledTimes(3);
    expect(res.toolCalls.map((t) => t.status)).toEqual(["success", "success", "success", "skipped", "skipped"]);
    expect(res.modelCalls).toBe(2);
    expect(model.requests).toHaveLength(2);
    expect(res.response).toBe("final");
  });

  it("dry-run simulates risk>0 tools but still executes LEVEL 0 read-only tools", async () => {
    h = createHarness({ dryRun: true, policy: { autonomyLevel: 1 } }); // explicit elevation (test-only)
    await withTimeServer(h);
    await connectInMemory(h.gateway, "faulty", createFaultyServer(), { write_file: 1 });
    await h.gateway.registerTools("faulty", h.registry);
    const ro = await h.orchestrator.invoke({ toolName: GET_TIME_TOOL, args: {} });
    const rw = await h.orchestrator.invoke({ toolName: "write_file", args: { path: "/tmp/x" } });
    expect(ro).toMatchObject({ status: "success", executed: true });
    expect(rw).toMatchObject({ status: "dry_run_simulated", executed: false });
  });
});

/**
 * Owner-required policy tests (ADR-012, revised 2026-10-07).
 * Risk level and autonomy level are separate; autonomy 0 = manual confirmation
 * for EVERY tool call; permission is decided BEFORE any execution.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { VantaRuntime } from "../src/core/runtime.js";
import { loadConfigFromEnv } from "../src/config/schema.js";
import { createTimeServer, GET_TIME_TOOL, TIME_SERVER_ID } from "../src/mcp/servers/time-server.js";
import { DefaultToolOrchestrator } from "../src/tools/orchestrator.js";
import { PolicyPermissionEngine, type PermissionDecision, type PermissionRequest } from "../src/tools/permissions.js";
import { createFaultyServer } from "./fixtures/faulty-server.js";
import { connectInMemory, createHarness, ScriptedModelProvider, type Harness } from "./helpers/fakes.js";

const call = (name: string, args: unknown = {}, id = "c1") => ({ id, name, arguments: args as never });

async function withTools(h: Harness) {
  await connectInMemory(h.gateway, TIME_SERVER_ID, createTimeServer(), { [GET_TIME_TOOL]: 0 });
  await h.gateway.registerTools(TIME_SERVER_ID, h.registry);
  // Faulty fixture: write_file classified LEVEL 2; explode/slow left UNCLASSIFIED.
  await connectInMemory(h.gateway, "faulty", createFaultyServer(), { write_file: 2 });
  await h.gateway.registerTools("faulty", h.registry);
}

describe("owner policy: risk vs autonomy (ADR-012 rev.)", () => {
  let h: Harness;
  afterEach(async () => {
    await h?.gateway.close();
  });

  it("production default config is autonomy 0", () => {
    expect(loadConfigFromEnv({}).autonomyLevel).toBe(0);
  });

  it("[P1] autonomy 0 + risk-0 get_time → APPROVAL_REQUIRED (AWAITING_APPROVAL), NOT executed, fed back to model", async () => {
    h = createHarness(); // production default: autonomy 0
    await withTools(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: [call(GET_TIME_TOOL, { timezone: "UTC" })] },
      { content: "I need your approval to check the clock." },
    ]);
    const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("time?");

    expect(execSpy).not.toHaveBeenCalled();
    expect(res.toolCalls[0]).toMatchObject({
      status: "approval_required",
      taskState: "AWAITING_APPROVAL",
      executed: false,
      permission: { kind: "require_approval", rule: "manual_confirmation_required" },
    });
    const fed = JSON.parse(model.requests[1]!.messages.find((m) => m.role === "tool")!.content);
    expect(fed).toMatchObject({ status: "approval_required", taskState: "AWAITING_APPROVAL" });
    expect(res.response).toContain("approval");
  });

  it("[P2] explicitly elevated autonomy 1 → risk-0 get_time executes", async () => {
    h = createHarness({ policy: { autonomyLevel: 1 } }); // EXPLICIT test-only elevation
    await withTools(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const model = new ScriptedModelProvider([
      { content: "", toolCalls: [call(GET_TIME_TOOL, { timezone: "UTC" })] },
      { content: "done" },
    ]);
    const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn("time?");
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(res.toolCalls[0]).toMatchObject({ status: "success", executed: true, permission: { kind: "allow", rule: "risk_within_autonomy" } });
  });

  it("[P3] risk above autonomy (write_file risk 2 at autonomy 1) → DENIED, NOT executed", async () => {
    h = createHarness({ policy: { autonomyLevel: 1 } });
    await withTools(h);
    const execSpy = vi.spyOn(h.gateway, "execute");
    const r = await h.orchestrator.invoke({ toolName: "write_file", args: { path: "/tmp/x" } });
    expect(execSpy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ status: "denied", executed: false, permission: { kind: "deny", rule: "risk_exceeds_autonomy" } });
  });

  describe("[P4] unknown / unclassified tools → DENIED at every autonomy level", () => {
    for (const autonomy of [0, 1, 4] as const) {
      it(`autonomy ${autonomy}: unknown name and unclassified MCP tool are denied, never executed`, async () => {
        h = createHarness({ policy: { autonomyLevel: autonomy } });
        await withTools(h);
        const execSpy = vi.spyOn(h.gateway, "execute");

        const unknown = await h.orchestrator.invoke({ toolName: "does_not_exist", args: {} });
        expect(unknown).toMatchObject({ status: "denied", executed: false, permission: { kind: "deny", rule: "unknown_tool" } });

        expect(h.registry.get("explode")).toMatchObject({ riskClassified: false, riskLevel: 4 });
        const unclassified = await h.orchestrator.invoke({ toolName: "explode", args: {} });
        expect(unclassified).toMatchObject({ status: "denied", executed: false, permission: { kind: "deny", rule: "unclassified_tool" } });

        expect(execSpy).not.toHaveBeenCalled();
      });
    }
  });

  describe("[P5] permission decision happens BEFORE execution", () => {
    function instrumented(autonomy: 0 | 1, harness: Harness) {
      const order: string[] = [];
      const decisions: PermissionDecision[] = [];
      const engine = new PolicyPermissionEngine({ autonomyLevel: autonomy });
      const permissions = {
        evaluate: vi.fn(async (r: PermissionRequest) => {
          order.push(`permission:${r.toolName}`);
          const d = await engine.evaluate(r);
          decisions.push(d);
          return d;
        }),
      };
      const original = harness.gateway.execute.bind(harness.gateway);
      const execSpy = vi.spyOn(harness.gateway, "execute").mockImplementation(async (tool, args, opts) => {
        order.push(`execute:${tool.name}`);
        // Decision must already be recorded when the executor runs.
        expect(decisions.at(-1)?.kind).toBe("allow");
        return original(tool, args, opts);
      });
      const orchestrator = new DefaultToolOrchestrator({
        registry: harness.registry,
        permissions,
        executors: { mcp: harness.gateway },
      });
      return { order, decisions, permissions, execSpy, orchestrator };
    }

    it("allowed call: permission evaluated and recorded, THEN executor invoked", async () => {
      h = createHarness();
      await withTools(h);
      const t = instrumented(1, h); // explicit elevation
      const r = await t.orchestrator.invoke({ toolName: GET_TIME_TOOL, args: {} });
      expect(r.status).toBe("success");
      expect(t.order).toEqual([`permission:${GET_TIME_TOOL}`, `execute:${GET_TIME_TOOL}`]);
      expect(t.execSpy).toHaveBeenCalledTimes(1);
    });

    it("approval-required / denied calls: permission evaluated, executor has ZERO calls", async () => {
      h = createHarness();
      await withTools(h);
      const t = instrumented(0, h);
      const a = await t.orchestrator.invoke({ toolName: GET_TIME_TOOL, args: {} });
      const d = await t.orchestrator.invoke({ toolName: "does_not_exist", args: {} });
      expect([a.status, d.status]).toEqual(["approval_required", "denied"]);
      expect(t.permissions.evaluate).toHaveBeenCalledTimes(2);
      expect(t.execSpy).toHaveBeenCalledTimes(0);
      expect(t.order).toEqual([`permission:${GET_TIME_TOOL}`, "permission:does_not_exist"]);
    });

    it("permission precedes schema validation: malformed args at autonomy 0 still report approval_required", async () => {
      h = createHarness();
      await withTools(h);
      const r = await h.orchestrator.invoke({ toolName: GET_TIME_TOOL, args: { timezone: 42 } });
      expect(r.status).toBe("approval_required");
    });
  });
});

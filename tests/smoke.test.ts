import { describe, expect, it } from "vitest";
import { getPhaseInfo, loadConfigFromEnv, MAX_TOOL_CALLS_HARD_CAP, redactSecrets } from "../src/index.js";
import { TaskStatus } from "../src/core/task.js";
import { InMemoryToolRegistry } from "../src/tools/registry.js";

describe("smoke", () => {
  it("reports Phase 1 status", () => {
    expect(getPhaseInfo()).toMatchObject({ phase: 2 });
  });

  it("loads safe default config from empty env", () => {
    const cfg = loadConfigFromEnv({});
    expect(cfg).toMatchObject({
      autonomyLevel: 0,
      dryRun: true,
      modelEndpoint: "http://127.0.0.1:11434",
      modelName: "llama3.2",
      toolDenylist: [],
      maxToolCallsPerTurn: MAX_TOOL_CALLS_HARD_CAP,
    });
    expect(cfg.toolAllowlist).toBeUndefined();
  });

  it("parses allow/deny lists and clamps the tool-call cap", () => {
    const cfg = loadConfigFromEnv({ VANTA_TOOL_ALLOWLIST: "get_time, x", VANTA_TOOL_DENYLIST: "y", VANTA_MAX_TOOL_CALLS: "50" });
    expect(cfg.toolAllowlist).toEqual(["get_time", "x"]);
    expect(cfg.toolDenylist).toEqual(["y"]);
    expect(cfg.maxToolCallsPerTurn).toBe(3);
  });

  it("redacts secret-looking keys", () => {
    expect(redactSecrets({ api_key: "s", modelName: "llama" })).toEqual({ api_key: "[REDACTED]", modelName: "llama" });
  });

  it("registry rejects duplicate names and filters by risk", () => {
    const r = new InMemoryToolRegistry();
    r.register({ name: "a", description: "", parameters: {}, riskLevel: 0, source: "native" });
    r.register({ name: "b", description: "", parameters: {}, riskLevel: 2, source: "native" });
    expect(() => r.register({ name: "a", description: "", parameters: {}, riskLevel: 0, source: "native" })).toThrow();
    expect(r.listByRisk(0).map((t) => t.name)).toEqual(["a"]);
  });

  it("exposes TaskStatus lifecycle enums (enforced by the Phase 2 Task Engine)", () => {
    expect(TaskStatus.CREATED).toBe("CREATED");
  });
});

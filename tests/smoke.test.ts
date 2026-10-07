import { describe, expect, it } from "vitest";
import { getPhaseInfo, loadConfigFromEnv, redactSecrets } from "../src/index.js";
import { InMemoryToolRegistry } from "../src/tools/registry.js";
import { StubPermissionEngine } from "../src/tools/permissions.js";
import { TaskStatus } from "../src/core/task.js";

describe("Phase 0 smoke", () => {
  it("reports Phase 0 architecture status", () => {
    const info = getPhaseInfo();
    expect(info.phase).toBe(0);
    expect(info.name).toBe("Architecture");
  });

  it("loads safe default config from empty env", () => {
    const cfg = loadConfigFromEnv({});
    expect(cfg.autonomyLevel).toBe(0);
    expect(cfg.dryRun).toBe(true);
    expect(cfg.modelEndpoint).toContain("127.0.0.1");
  });

  it("redacts secret-looking keys", () => {
    const out = redactSecrets({
      api_key: "super-secret",
      modelName: "llama",
    });
    expect(out.api_key).toBe("[REDACTED]");
    expect(out.modelName).toBe("llama");
  });

  it("registers tools and filters by risk", () => {
    const registry = new InMemoryToolRegistry();
    registry.register({
      name: "read_file",
      description: "Read a local file",
      parameters: { type: "object" },
      riskLevel: 0,
      source: "native",
    });
    registry.register({
      name: "delete_file",
      description: "Delete a local file",
      parameters: { type: "object" },
      riskLevel: 2,
      source: "native",
    });
    expect(registry.listByRisk(0)).toHaveLength(1);
    expect(registry.listByRisk(2)).toHaveLength(2);
  });

  it("permission engine requires approval above autonomy", async () => {
    const engine = new StubPermissionEngine();
    const decision = await engine.evaluate({
      taskId: "t1",
      toolName: "delete_file",
      riskLevel: 2,
      autonomyLevel: 0,
      dryRun: false,
    });
    expect(decision.kind).toBe("require_approval");
  });

  it("exposes TaskStatus lifecycle enums", () => {
    expect(TaskStatus.CREATED).toBe("CREATED");
    expect(TaskStatus.COMPLETED).toBe("COMPLETED");
    expect(TaskStatus.FAILED).toBe("FAILED");
  });
});

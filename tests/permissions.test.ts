import { describe, expect, it } from "vitest";
import { PolicyPermissionEngine } from "../src/tools/permissions.js";
import type { RiskLevel } from "../src/core/types.js";

const req = (toolName: string, riskLevel: RiskLevel, dryRun = false) => ({ toolName, riskLevel, requestedBy: "model" as const, dryRun });

describe("PolicyPermissionEngine (deterministic policy)", () => {
  it("default autonomy 0 allows LEVEL 0 read-only tools", async () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 0 });
    expect(await e.evaluate(req("get_time", 0))).toMatchObject({ kind: "allow", rule: "risk_within_autonomy" });
  });

  it("requires approval when risk exceeds autonomy, at every level", () => {
    for (const autonomy of [0, 1, 2, 3] as const) {
      const e = new PolicyPermissionEngine({ autonomyLevel: autonomy });
      expect(e.evaluateSync(req("t", (autonomy + 1) as RiskLevel)).kind).toBe("require_approval");
      expect(e.evaluateSync(req("t", autonomy)).kind).toBe("allow");
    }
  });

  it("denylist wins over allowlist and autonomy 4", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 4, allowlist: ["get_time"], denylist: ["get_time"] });
    expect(e.evaluateSync(req("get_time", 0))).toMatchObject({ kind: "deny", rule: "denylist" });
  });

  it("allowlist excludes unlisted tools even at LEVEL 0", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 0, allowlist: [] });
    expect(e.evaluateSync(req("get_time", 0))).toMatchObject({ kind: "deny", rule: "not_in_allowlist" });
  });

  it("dry-run does not bypass policy", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 0 });
    expect(e.evaluateSync(req("write", 2, true)).kind).toBe("require_approval");
  });

  it("invalid risk level fails closed", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 4 });
    expect(e.evaluateSync(req("weird", 7 as RiskLevel))).toMatchObject({ kind: "deny", rule: "invalid_risk_level" });
  });
});

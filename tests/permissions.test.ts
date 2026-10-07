import { describe, expect, it } from "vitest";
import { PolicyPermissionEngine, type PermissionRequest } from "../src/tools/permissions.js";
import type { AutonomyLevel, RiskLevel } from "../src/core/types.js";

const req = (toolName: string, riskLevel: RiskLevel | undefined, extra: Partial<PermissionRequest> = {}): PermissionRequest => ({
  toolName,
  riskLevel,
  registered: true,
  riskClassified: riskLevel !== undefined,
  requestedBy: "model",
  dryRun: false,
  ...extra,
});

describe("PolicyPermissionEngine (ADR-012 rev. 2026-10-07)", () => {
  it("autonomy 0 requires manual confirmation for every classified risk level, including 0", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 0 });
    for (const risk of [0, 1, 2, 3, 4] as const) {
      expect(e.evaluateSync(req("t", risk))).toMatchObject({ kind: "require_approval", rule: "manual_confirmation_required" });
    }
  });

  it("autonomy N>=1 allows risk <= N and DENIES risk > N", () => {
    for (const n of [1, 2, 3, 4] as AutonomyLevel[]) {
      const e = new PolicyPermissionEngine({ autonomyLevel: n });
      for (const risk of [0, 1, 2, 3, 4] as const) {
        const d = e.evaluateSync(req("t", risk));
        expect(d.kind).toBe(risk <= n ? "allow" : "deny");
        if (risk > n) expect(d.rule).toBe("risk_exceeds_autonomy");
      }
    }
  });

  it("unknown and unclassified tools are denied at every autonomy level (incl. 0 and 4)", () => {
    for (const n of [0, 1, 4] as AutonomyLevel[]) {
      const e = new PolicyPermissionEngine({ autonomyLevel: n });
      expect(e.evaluateSync(req("ghost", undefined, { registered: false }))).toMatchObject({ kind: "deny", rule: "unknown_tool" });
      expect(e.evaluateSync(req("raw", 4, { riskClassified: false }))).toMatchObject({ kind: "deny", rule: "unclassified_tool" });
      expect(e.evaluateSync(req("weird", 7 as RiskLevel))).toMatchObject({ kind: "deny", rule: "unclassified_tool" });
    }
  });

  it("denylist wins over allowlist and autonomy 4", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 4, allowlist: ["get_time"], denylist: ["get_time"] });
    expect(e.evaluateSync(req("get_time", 0))).toMatchObject({ kind: "deny", rule: "denylist" });
  });

  it("allowlist excludes unlisted tools even when elevated", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 4, allowlist: [] });
    expect(e.evaluateSync(req("get_time", 0))).toMatchObject({ kind: "deny", rule: "not_in_allowlist" });
  });

  it("dry-run does not bypass policy", () => {
    expect(new PolicyPermissionEngine({ autonomyLevel: 0 }).evaluateSync(req("t", 0, { dryRun: true })).kind).toBe("require_approval");
    expect(new PolicyPermissionEngine({ autonomyLevel: 1 }).evaluateSync(req("t", 2, { dryRun: true })).kind).toBe("deny");
  });

  it("who requested the call never changes the decision", () => {
    const e = new PolicyPermissionEngine({ autonomyLevel: 0 });
    for (const by of ["model", "user", "system"] as const) {
      expect(e.evaluateSync(req("t", 0, { requestedBy: by })).kind).toBe("require_approval");
    }
  });
});

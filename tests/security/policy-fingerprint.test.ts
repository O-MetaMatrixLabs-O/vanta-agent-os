/** Stage 1: minimal policy projection + fingerprint (P-1…P-5). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPolicySnapshot, type PolicySnapshot, type PolicySnapshotInput } from "../../src/security/policy-snapshot.js";
import { clampApprovalMaxRisk, policyFingerprint, policyProjection } from "../../src/security/policy-fingerprint.js";
import { PolicyPermissionEngine } from "../../src/tools/permissions.js";
import type { ToolDefinition } from "../../src/tools/registry.js";

const tool: ToolDefinition = {
  name: "write_file", description: "w", source: "mcp", mcpServerId: "fs-local", mcpToolName: "write_file",
  riskLevel: 2, riskClassified: true, idempotent: false, parameters: { type: "object" },
};
const snap = (o: Partial<PolicySnapshotInput> = {}) => createPolicySnapshot({ autonomyLevel: 0, dryRun: false, ...o });
const fpOf = (policy: PolicySnapshot, t: ToolDefinition = tool, max = 2) => policyFingerprint(policyProjection({ policy, tool: t, approvalMaxRisk: max }));
const fp = (o: Partial<PolicySnapshotInput> = {}, t: ToolDefinition = tool, max = 2) => fpOf(snap(o), t, max);
const base = fp();

afterEach(() => vi.restoreAllMocks());

describe("policy fingerprint", () => {
  it("P-1 each relevant field changed in isolation → different fingerprint", () => {
    const variants: Record<string, string> = {
      deny: fp({ toolDenylist: ["write_file"] }),
      allowlistMode: fp({ toolAllowlist: ["write_file"] }),
      allowlistMembership: fp({ toolAllowlist: ["other"] }),
      risk: fp({}, { ...tool, riskLevel: 3 }),
      classified: fp({}, { ...tool, riskClassified: false }),
      idempotent: fp({}, { ...tool, idempotent: true }),
      autonomy: fp({ autonomyLevel: 1 }),
      maxRisk: fp({}, tool, 1),
      policyVersion: fpOf({ ...snap(), policyVersion: 2 } as unknown as PolicySnapshot),
      toolName: fp({}, { ...tool, name: "write_file2" }),
      toolSource: fp({}, { ...tool, source: "native", mcpServerId: undefined, mcpToolName: undefined }),
      serverId: fp({}, { ...tool, mcpServerId: "fs-other" }),
      serverToolName: fp({}, { ...tool, mcpToolName: "other" }),
    };
    for (const [k, v] of Object.entries(variants)) expect(v, k).not.toBe(base);
    expect(fp({ toolAllowlist: ["write_file"] })).not.toBe(fp({ toolAllowlist: ["other"] }));
    expect(new Set(Object.values(variants)).size).toBe(Object.keys(variants).length);
  });

  it("P-2 unrelated changes → same fingerprint (other tool on lists, extra allowlist entries, dry-run, other MCP config)", () => {
    expect(fp({ toolDenylist: ["some_other_tool"] })).toBe(base);
    expect(fp({ toolAllowlist: ["write_file", "x"] })).toBe(fp({ toolAllowlist: ["write_file", "y", "z"] }));
    expect(fp({ dryRun: true })).toBe(base);
    expect(JSON.stringify(policyProjection({ policy: snap({ dryRun: true }), tool, approvalMaxRisk: 2 }))).not.toMatch(/dry/i);
    // Other MCP-server configuration (transport, command, description) is not projected.
    expect(fp({}, { ...tool, description: "different", parameters: { type: "object", properties: {} } })).toBe(base);
  });

  it("P-3 maxRisk > 3 clamps to 3; risk 4 never approvable", () => {
    expect(clampApprovalMaxRisk(4)).toBe(3);
    expect(clampApprovalMaxRisk(99)).toBe(3);
    expect(clampApprovalMaxRisk(-1)).toBe(0);
    expect(() => clampApprovalMaxRisk(2.5)).toThrow(TypeError);
    expect(fp({}, tool, 4)).toBe(fp({}, tool, 3));
    const p = policyProjection({ policy: snap(), tool, approvalMaxRisk: 9 });
    expect(p.approval.maxRisk).toBe(3);
    expect(p.globalRestrictions).toEqual({ approvalAbsoluteMaxRisk: 3, riskFourApprovable: false, unknownToolsDenied: true, unclassifiedToolsDenied: true });
  });

  it("P-4 native tool without riskClassified is classified (orchestrator.ts:310); MCP without it is not", () => {
    const { riskClassified: _r, ...unset } = tool;
    const native = { ...unset, source: "native" as const, mcpServerId: undefined, mcpToolName: undefined };
    expect(policyProjection({ policy: snap(), tool: native, approvalMaxRisk: 2 }).classification.classified).toBe(true);
    expect(policyProjection({ policy: snap(), tool: unset, approvalMaxRisk: 2 }).classification.classified).toBe(false);
  });

  it("P-5 the module never calls evaluate; projection is frozen data", () => {
    const spy = vi.spyOn(PolicyPermissionEngine.prototype, "evaluate");
    const p = policyProjection({ policy: snap(), tool, approvalMaxRisk: 2 });
    policyFingerprint(p);
    expect(spy).toHaveBeenCalledTimes(0);
    expect(Object.isFrozen(p) && Object.isFrozen(p.tool) && Object.isFrozen(p.globalRestrictions)).toBe(true);
  });
});

/**
 * Stage 2: approval-context builder tests (frozen vectors, D-5 immutable AuthorizationRequest,
 * D-7 frozen ToolDefinition copy, D-8 native classification agreement, Q6 unrepresentable args).
 */
import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/observability/logger.js";
import { buildAuthorizationRequest, toApprovalContext, type BuildAuthorizationRequestInput } from "../../src/security/approval-context.js";
import type { RequestNonce } from "../../src/security/approval-types.js";
import { policyProjection } from "../../src/security/policy-fingerprint.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecuritySetup } from "../../src/security/setup.js";
import type { ApprovalCandidate } from "../../src/tools/permissions.js";
import type { ToolDefinition } from "../../src/tools/registry.js";
import { FROZEN } from "./hashing.test.js";

const NOW = 1_700_000_000_000;

function makeTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "write_file",
    description: "write a file",
    source: "mcp",
    mcpServerId: "fs-local",
    mcpToolName: "write_file",
    riskLevel: 2,
    riskClassified: true,
    idempotent: false,
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    ...over,
  };
}

function makeInput(over: Partial<BuildAuthorizationRequestInput> = {}): BuildAuthorizationRequestInput {
  return {
    taskId: "t-mywpiww0-1a2b3c4d",
    stepId: "write",
    attempt: 1,
    policy: createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 }),
    tool: makeTool(),
    resolvedArgs: { path: "/home/matt/notes.txt", content: "Meeting moved to 3pm" },
    rawArgs: { path: "/home/matt/notes.txt", content: { $fromStep: "draft" } },
    stepKinds: (s) => (s === "draft" ? "model" : "tool"),
    simulated: () => false,
    requestNonce: "4f1c2a9e0b7d6c35" as RequestNonce,
    now: NOW,
    ...over,
  };
}

describe("Stage 2: approval-context builder", () => {
  it("reproduces ADR-017 §5.6 frozen vectors end-to-end", () => {
    const authReq = buildAuthorizationRequest(makeInput());
    expect(authReq.schemaHash).toBe(FROZEN.schemaHash);
    expect(authReq.policyFingerprint).toBe(FROZEN.policyFingerprint);
    expect(authReq.evidence.recomputedBindingHash).toBe(FROZEN.bindingHash);
    expect(authReq.unrepresentableReason).toBeNull();
  });

  it("end-to-end: builder → PE allow_with_approval; setup.policy identity preserved", async () => {
    const policy = createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 });
    const tool = makeTool();
    const setup = await createSecuritySetup({ policy, logger: silentLogger, toolTimeoutMs: 1000, nativeTools: [tool] });

    const authReq = buildAuthorizationRequest(makeInput({ policy: setup.policy, tool }));
    expect(authReq.policy).toBe(setup.policy);

    const cand: ApprovalCandidate = {
      approvalId: "apr-42",
      state: "GRANTED",
      taskId: authReq.taskId,
      stepId: authReq.stepId,
      attempt: authReq.attempt,
      bindingHash: authReq.evidence.recomputedBindingHash!,
      requestedAt: NOW - 1000,
      expiresAt: NOW + 60_000,
    };
    const decision = await setup.permissions.evaluate({
      toolName: tool.name,
      registered: true,
      riskLevel: tool.riskLevel,
      riskClassified: true,
      requestedBy: "system",
      dryRun: setup.policy.dryRun,
      approval: toApprovalContext(authReq, cand),
    });
    expect(decision).toMatchObject({ kind: "allow_with_approval", rule: "scoped_approval", approvalId: "apr-42" });

    // Tampered args → different recomputedBindingHash → PE refuses.
    const tampered = buildAuthorizationRequest(makeInput({ policy: setup.policy, tool, resolvedArgs: { path: "/etc/passwd", content: "Meeting moved to 3pm" } }));
    const rejected = await setup.permissions.evaluate({
      toolName: tool.name,
      registered: true,
      riskLevel: tool.riskLevel,
      riskClassified: true,
      requestedBy: "system",
      dryRun: setup.policy.dryRun,
      approval: toApprovalContext(tampered, cand),
    });
    expect(rejected.kind).toBe("require_approval");
    expect(rejected.reason).toContain("approval_binding_mismatch");
  });

  it("policy ceiling change changes policyFingerprint and invalidates candidate", async () => {
    const p2 = createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 });
    const p3 = createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 3 });
    const r2 = buildAuthorizationRequest(makeInput({ policy: p2 }));
    const r3 = buildAuthorizationRequest(makeInput({ policy: p3 }));
    expect(r2.policyFingerprint).not.toBe(r3.policyFingerprint);
    expect(r2.evidence.recomputedBindingHash).not.toBe(r3.evidence.recomputedBindingHash);
  });

  it("D-5 & D-7: AuthorizationRequest, frozen ToolDefinition copy, and canonical args are deep-frozen and immune to caller mutation", () => {
    const tool = makeTool();
    const resolvedArgs = { path: "/home/matt/notes.txt", content: "Meeting moved to 3pm" };
    const authReq = buildAuthorizationRequest(makeInput({ tool, resolvedArgs }));

    // Mutate caller's inputs after construction.
    resolvedArgs.path = "/etc/shadow";
    (tool as { riskLevel: number }).riskLevel = 0;
    ((tool.parameters as Record<string, unknown>).properties as Record<string, unknown>).evil = { type: "string" };

    expect(authReq.args).toEqual({ path: "/home/matt/notes.txt", content: "Meeting moved to 3pm" });
    expect(authReq.tool.riskLevel).toBe(2);
    expect(((authReq.tool.parameters as Record<string, unknown>).properties as Record<string, unknown>).evil).toBeUndefined();
    expect(authReq.evidence.recomputedBindingHash).toBe(FROZEN.bindingHash);

    for (const obj of [authReq, authReq.tool, authReq.tool.parameters, authReq.args, authReq.provenance, authReq.evidence]) {
      expect(Object.isFrozen(obj)).toBe(true);
    }
    expect(() => {
      (authReq.args as Record<string, unknown>).path = "/x";
    }).toThrow(TypeError);
    expect(() => {
      (authReq.tool as { riskLevel: number }).riskLevel = 0;
    }).toThrow(TypeError);
  });

  it("Q6: unrepresentable args or schema → recomputedBindingHash: null (not approvable); normal allow unaffected", async () => {
    for (const badArgs of [
      { path: 2 ** 60, content: "x" },
      { path: NaN, content: "x" },
      { path: "\ud800", content: "x" },
      { path: new Date(), content: "x" },
      { path: { $fromStep: "draft" }, content: "x" },
    ]) {
      const authReq = buildAuthorizationRequest(makeInput({ resolvedArgs: badArgs }));
      expect(authReq.evidence.recomputedBindingHash).toBeNull();
      expect(authReq.args).toBeNull();
      expect(authReq.envelope).toBeNull();
      expect(authReq.unrepresentableReason).toBeTruthy();
    }

    const badSchemaTool = makeTool({ parameters: { type: "object", max: 2 ** 60 } as never });
    const badSchemaReq = buildAuthorizationRequest(makeInput({ tool: badSchemaTool }));
    expect(badSchemaReq.schemaHash).toBeNull();
    expect(badSchemaReq.evidence.recomputedBindingHash).toBeNull();
    expect(badSchemaReq.unrepresentableReason).toContain("unrepresentable tool schema");

    // Normal allow path (autonomy >= risk) still allows unaffected.
    const policy = createPolicySnapshot({ autonomyLevel: 2, dryRun: false });
    const setup = await createSecuritySetup({ policy, logger: silentLogger, toolTimeoutMs: 1000 });
    const d = await setup.permissions.evaluate({
      toolName: "write_file",
      registered: true,
      riskLevel: 2,
      riskClassified: true,
      requestedBy: "system",
      dryRun: false,
      approval: toApprovalContext(badSchemaReq),
    });
    expect(d.kind).toBe("allow");
  });

  it("simulated provenance flows from builder into PE eligibility refusal", async () => {
    const policy = createPolicySnapshot({ autonomyLevel: 0, dryRun: false, approvalMaxRisk: 2 });
    const setup = await createSecuritySetup({ policy, logger: silentLogger, toolTimeoutMs: 1000 });
    const authReq = buildAuthorizationRequest(makeInput({ policy, simulated: (s) => s === "draft" }));
    expect(authReq.evidence.provenanceLabels).toContain("simulated:draft");

    const cand: ApprovalCandidate = {
      approvalId: "apr-sim",
      state: "GRANTED",
      taskId: authReq.taskId,
      stepId: authReq.stepId,
      attempt: authReq.attempt,
      bindingHash: authReq.evidence.recomputedBindingHash!,
      requestedAt: NOW - 1000,
      expiresAt: NOW + 60_000,
    };
    const d = await setup.permissions.evaluate({
      toolName: "write_file",
      registered: true,
      riskLevel: 2,
      riskClassified: true,
      requestedBy: "system",
      dryRun: false,
      approval: toApprovalContext(authReq, cand),
    });
    expect(d.kind).toBe("require_approval");
  });

  it("D-8: native-tool classification default agrees between orchestrator.authorize and policyProjection", async () => {
    const policy = createPolicySnapshot({ autonomyLevel: 4, dryRun: false });
    const cases: Array<{ name: string; source: "native" | "mcp"; riskClassified?: boolean; expectedClassified: boolean }> = [
      { name: "nat_unset", source: "native", riskClassified: undefined, expectedClassified: true },
      { name: "nat_true", source: "native", riskClassified: true, expectedClassified: true },
      { name: "nat_false", source: "native", riskClassified: false, expectedClassified: false },
      { name: "mcp_unset", source: "mcp", riskClassified: undefined, expectedClassified: false },
      { name: "mcp_true", source: "mcp", riskClassified: true, expectedClassified: true },
      { name: "mcp_false", source: "mcp", riskClassified: false, expectedClassified: false },
    ];
    const tools: ToolDefinition[] = cases.map((c) => ({
      name: c.name,
      description: c.name,
      source: c.source,
      ...(c.source === "mcp" ? { mcpServerId: "srv", mcpToolName: c.name } : {}),
      riskLevel: 1,
      ...(c.riskClassified !== undefined ? { riskClassified: c.riskClassified } : {}),
      parameters: { type: "object" },
    }));
    const setup = await createSecuritySetup({ policy, logger: silentLogger, toolTimeoutMs: 1000, nativeTools: tools });

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const t = tools[i]!;
      const decision = await setup.orchestrator.authorize({ toolName: t.name });
      const orchClassified = decision.rule !== "unclassified_tool";
      const projClassified = policyProjection({ policy, tool: t, approvalMaxRisk: policy.approvalMaxRisk }).classification.classified;
      const metaClassified = setup.toolMetadata.get(t.name)?.riskClassified;
      expect(orchClassified, c.name).toBe(c.expectedClassified);
      expect(projClassified, c.name).toBe(c.expectedClassified);
      expect(metaClassified, c.name).toBe(c.expectedClassified);
    }
  });
});

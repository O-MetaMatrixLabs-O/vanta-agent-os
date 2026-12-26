/**
 * Stage 2: Permission Engine scoped-approval integration (SA-25…SA-36, SA-64…SA-71,
 * fail-closed matrix, D-4 orchestrator gate, D-6 extra checks, ADR-012 byte-identity).
 */
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { isRiskLevel, type AutonomyLevel, type RiskLevel } from "../../src/core/types.js";
import { silentLogger } from "../../src/observability/logger.js";
import { buildAuthorizationRequest, toApprovalContext } from "../../src/security/approval-context.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecuritySetup } from "../../src/security/setup.js";
import { DefaultToolOrchestrator, type ToolExecutor } from "../../src/tools/orchestrator.js";
import {
  PolicyPermissionEngine,
  type ApprovalCandidate,
  type ApprovalEvidence,
  type PermissionDecision,
  type PermissionEngine,
  type PermissionPolicy,
  type PermissionRequest,
} from "../../src/tools/permissions.js";
import { InMemoryToolRegistry, type ToolDefinition } from "../../src/tools/registry.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW = 1_700_000_000_000;
const TTL_15M = 15 * 60 * 1000;
const TTL_24H = 24 * 60 * 60 * 1000;

function candidate(over: Partial<ApprovalCandidate> = {}): ApprovalCandidate {
  return {
    approvalId: "apr-1",
    state: "GRANTED",
    taskId: "t-1",
    stepId: "s-1",
    attempt: 1,
    bindingHash: HASH_A,
    requestedAt: NOW - 1000,
    expiresAt: NOW + TTL_15M,
    ...over,
  };
}

function evidence(over: Partial<ApprovalEvidence> = {}): ApprovalEvidence {
  return {
    taskId: "t-1",
    stepId: "s-1",
    attempt: 1,
    recomputedBindingHash: HASH_A,
    provenanceLabels: ["task_definition"],
    now: NOW,
    ...over,
  };
}

function req(over: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    toolName: "write_file",
    registered: true,
    riskLevel: 2,
    riskClassified: true,
    requestedBy: "system",
    dryRun: false,
    approval: { candidate: candidate(), evidence: evidence() },
    ...over,
  };
}

function pe(policy: Partial<PermissionPolicy> = {}): PolicyPermissionEngine {
  return new PolicyPermissionEngine({ autonomyLevel: 0, ...policy });
}

describe("Stage 2: SA-64…SA-71 hard denials, ceiling, autonomy immutability", () => {
  it("SA-64 denylisted + valid approval → deny (hard denial wins)", () => {
    const d = pe({ denylist: ["write_file"] }).evaluateSync(req());
    expect(d.kind).toBe("deny");
    expect(d.rule).toBe("denylist");
  });

  it("SA-65 not in allowlist + valid approval → deny", () => {
    const d = pe({ allowlist: ["other_tool"] }).evaluateSync(req());
    expect(d.kind).toBe("deny");
    expect(d.rule).toBe("not_in_allowlist");
  });

  it("SA-66 unknown tool + valid approval → deny", () => {
    const d = pe().evaluateSync(req({ registered: false }));
    expect(d.kind).toBe("deny");
    expect(d.rule).toBe("unknown_tool");
  });

  it("SA-67 unclassified tool + valid approval → deny", () => {
    const d = pe().evaluateSync(req({ riskClassified: false }));
    expect(d.kind).toBe("deny");
    expect(d.rule).toBe("unclassified_tool");
  });

  it("SA-68 risk 4 is NEVER approvable (even at ceiling 3 or 99)", () => {
    for (const approvalMaxRisk of [2, 3, 4, 99]) {
      const d = pe({ approvalMaxRisk }).evaluateSync(req({ riskLevel: 4 }));
      expect(d.kind).toBe("require_approval");
      expect(d.rule).toBe("manual_confirmation_required");
    }
  });

  it("SA-69 risk 3 with default ceiling 2 is not approvable; ceiling 3 allows it", () => {
    expect(pe().evaluateSync(req({ riskLevel: 3 })).kind).toBe("require_approval");
    expect(pe({ approvalMaxRisk: 2 }).evaluateSync(req({ riskLevel: 3 })).kind).toBe("require_approval");
    const ok = pe({ approvalMaxRisk: 3 }).evaluateSync(req({ riskLevel: 3 }));
    expect(ok).toMatchObject({ kind: "allow_with_approval", rule: "scoped_approval", approvalId: "apr-1" });
  });

  it("SA-70 ceiling configured > 3 clamps to 3; non-integer throws TypeError", () => {
    expect(pe({ approvalMaxRisk: 9 }).evaluateSync(req({ riskLevel: 3 })).kind).toBe("allow_with_approval");
    expect(pe({ approvalMaxRisk: 9 }).evaluateSync(req({ riskLevel: 4 })).kind).toBe("require_approval");
    expect(pe({ approvalMaxRisk: -5 }).evaluateSync(req({ riskLevel: 1 })).kind).toBe("require_approval");
    expect(() => pe({ approvalMaxRisk: 2.5 })).toThrow(TypeError);
  });

  it("SA-71 approval never mutates autonomy/ceiling and never authorizes a retry", () => {
    const policy: PermissionPolicy = { autonomyLevel: 0, approvalMaxRisk: 2, denylist: [] };
    const engine = new PolicyPermissionEngine(policy);
    const snapBefore = structuredClone(policy);

    const d1 = engine.evaluateSync(req());
    expect(d1.kind).toBe("allow_with_approval");
    expect(policy).toEqual(snapBefore);

    // Mutating caller's policy object after construction cannot raise ceiling or autonomy.
    policy.autonomyLevel = 4;
    policy.approvalMaxRisk = 3;
    expect(engine.evaluateSync(req({ riskLevel: 3 })).kind).toBe("require_approval");
    expect(engine.evaluateSync(req({ approval: undefined })).kind).toBe("require_approval");

    // No retry: attempt 1 candidate is NOT honored for attempt 2.
    const retry = engine.evaluateSync(req({ approval: { candidate: candidate({ attempt: 1 }), evidence: evidence({ attempt: 2 }) } }));
    expect(retry.kind).toBe("require_approval");
    expect(retry.reason).toContain("approval_identity");
  });

  it("D-2 ceiling comes strictly from PE policy, never from request or candidate", () => {
    const engine = pe({ approvalMaxRisk: 1 });
    // Even if a caller smuggles extra properties onto the request/candidate, PE ignores them.
    const smuggled = req({
      riskLevel: 2,
      approval: {
        candidate: { ...candidate(), approvalMaxRisk: 3 } as ApprovalCandidate,
        evidence: { ...evidence(), approvalMaxRisk: 3 } as ApprovalEvidence,
      },
    });
    expect(engine.evaluateSync(smuggled).kind).toBe("require_approval");
  });
});

describe("Stage 2: SA-25…SA-36 binding, lifecycle, expiry, autonomy interaction", () => {
  it("valid, eligible, matching approval → allow_with_approval(approvalId)", () => {
    const d = pe().evaluateSync(req());
    expect(d.kind).toBe("allow_with_approval");
    expect(d.rule).toBe("scoped_approval");
    expect(d.approvalId).toBe("apr-1");
  });

  it("SA-25 wrong task → not honored", () => {
    const d = pe().evaluateSync(req({ approval: { candidate: candidate({ taskId: "t-other" }), evidence: evidence() } }));
    expect(d.kind).toBe("require_approval");
    expect(d.reason).toContain("approval_identity");
  });

  it("SA-26 wrong step → not honored", () => {
    const d = pe().evaluateSync(req({ approval: { candidate: candidate({ stepId: "s-other" }), evidence: evidence() } }));
    expect(d.kind).toBe("require_approval");
    expect(d.reason).toContain("approval_identity");
  });

  it("SA-27…SA-33 binding hash mismatch (tool/server/schema/args/risk/idempotency/policy/provenance) → not honored", () => {
    const d = pe().evaluateSync(req({ approval: { candidate: candidate({ bindingHash: HASH_A }), evidence: evidence({ recomputedBindingHash: HASH_B }) } }));
    expect(d.kind).toBe("require_approval");
    expect(d.reason).toContain("approval_binding_mismatch");
  });

  it("SA-34 expiry boundary: now === expiresAt - 1 honored; now >= expiresAt not honored", () => {
    const expiresAt = NOW + 1000;
    const ok = pe().evaluateSync(req({ approval: { candidate: candidate({ expiresAt }), evidence: evidence({ now: expiresAt - 1 }) } }));
    expect(ok.kind).toBe("allow_with_approval");

    const exact = pe().evaluateSync(req({ approval: { candidate: candidate({ expiresAt }), evidence: evidence({ now: expiresAt }) } }));
    expect(exact.kind).toBe("require_approval");
    expect(exact.reason).toContain("approval_expired");

    const after = pe().evaluateSync(req({ approval: { candidate: candidate({ expiresAt }), evidence: evidence({ now: expiresAt + 1 }) } }));
    expect(after.kind).toBe("require_approval");
    expect(after.reason).toContain("approval_expired");
  });

  it("SA-35 every non-GRANTED state (and unknown strings) → not honored", () => {
    for (const state of ["PENDING", "CONSUMED", "REJECTED", "REVOKED", "EXPIRED", "INVALIDATED", "granted", "", "ALLOW"]) {
      const d = pe().evaluateSync(req({ approval: { candidate: candidate({ state }), evidence: evidence() } }));
      expect(d.kind, state).toBe("require_approval");
      expect(d.reason).toContain("approval_state");
    }
  });

  it("SA-36 policy allows by autonomy → returns allow (not allow_with_approval; approval ignored)", () => {
    const d = pe({ autonomyLevel: 2 }).evaluateSync(req({ riskLevel: 2 }));
    expect(d.kind).toBe("allow");
    expect(d.rule).toBe("risk_within_autonomy");
    expect(d.approvalId).toBeUndefined();
  });

  it("autonomy >= 1 with risk > autonomy (eligible): valid approval → allow_with_approval; missing/invalid → base deny (D-9)", () => {
    const engine = pe({ autonomyLevel: 1, approvalMaxRisk: 2 });
    const ok = engine.evaluateSync(req({ riskLevel: 2 }));
    expect(ok.kind).toBe("allow_with_approval");

    const missing = engine.evaluateSync(req({ riskLevel: 2, approval: { evidence: evidence() } }));
    expect(missing.kind).toBe("deny");
    expect(missing.rule).toBe("risk_exceeds_autonomy");

    const mismatch = engine.evaluateSync(req({ riskLevel: 2, approval: { candidate: candidate({ bindingHash: HASH_B }), evidence: evidence() } }));
    expect(mismatch.kind).toBe("deny");
    expect(mismatch.rule).toBe("risk_exceeds_autonomy");
  });
});

describe("Stage 2: fail-closed matrix (dry-run, simulated provenance, unrepresentable, D-6 extra checks)", () => {
  it("dry-run on for risk > 0 → not approvable; risk 0 still eligible", () => {
    expect(pe().evaluateSync(req({ riskLevel: 1, dryRun: true })).kind).toBe("require_approval");
    expect(pe().evaluateSync(req({ riskLevel: 0, dryRun: true })).kind).toBe("allow_with_approval");
  });

  it("simulated:* provenance → not approvable; model_output:* IS approvable (ADR-017 Q-E)", () => {
    const sim = pe().evaluateSync(req({ approval: { candidate: candidate(), evidence: evidence({ provenanceLabels: ["model_output:s1", "simulated:s1"] }) } }));
    expect(sim.kind).toBe("require_approval");

    const model = pe().evaluateSync(req({ approval: { candidate: candidate(), evidence: evidence({ provenanceLabels: ["model_output:draft"] }) } }));
    expect(model.kind).toBe("allow_with_approval");
  });

  it("recomputedBindingHash === null (unrepresentable args/schema, Q6) → not honored; allow path unaffected", () => {
    const d = pe().evaluateSync(req({ approval: { candidate: candidate(), evidence: evidence({ recomputedBindingHash: null }) } }));
    expect(d.kind).toBe("require_approval");
    expect(d.reason).toContain("approval_unrepresentable");

    const allowed = pe({ autonomyLevel: 2 }).evaluateSync(req({ riskLevel: 2, approval: { candidate: candidate(), evidence: evidence({ recomputedBindingHash: null }) } }));
    expect(allowed.kind).toBe("allow");
  });

  it("D-6a TTL > 24h or expiresAt <= requestedAt → not honored", () => {
    const over = pe().evaluateSync(req({ approval: { candidate: candidate({ requestedAt: NOW - 1000, expiresAt: NOW - 1000 + TTL_24H + 1 }), evidence: evidence() } }));
    expect(over.kind).toBe("require_approval");
    expect(over.reason).toContain("approval_ttl_exceeded");

    const exact24h = pe().evaluateSync(req({ approval: { candidate: candidate({ requestedAt: NOW - 1000, expiresAt: NOW - 1000 + TTL_24H }), evidence: evidence() } }));
    expect(exact24h.kind).toBe("allow_with_approval");

    const nonPositive = pe().evaluateSync(req({ approval: { candidate: candidate({ requestedAt: NOW + 100, expiresAt: NOW + 100 }), evidence: evidence() } }));
    expect(nonPositive.kind).toBe("require_approval");
    expect(nonPositive.reason).toContain("approval_ttl_exceeded");
  });

  it("D-6b non-64-hex / uppercase bindingHash → not honored", () => {
    for (const bad of ["", "abc", "A".repeat(64), "g".repeat(64), "a".repeat(63), "a".repeat(65)]) {
      const d = pe().evaluateSync(req({ approval: { candidate: candidate({ bindingHash: bad }), evidence: evidence({ recomputedBindingHash: bad }) } }));
      expect(d.kind, bad).toBe("require_approval");
    }
  });

  it("D-6c attempt not an integer >= 1 → not honored", () => {
    for (const attempt of [0, -1, 1.5, NaN, Infinity]) {
      const d = pe().evaluateSync(req({ approval: { candidate: candidate({ attempt }), evidence: evidence({ attempt }) } }));
      expect(d.kind, String(attempt)).toBe("require_approval");
      expect(d.reason).toContain("approval_attempt_invalid");
    }
  });

  it("malformed candidate or evidence (NaN timestamps, missing fields) → fails closed", () => {
    expect(pe().evaluateSync(req({ approval: { evidence: evidence() } })).kind).toBe("require_approval");
    expect(pe().evaluateSync(req({ approval: { candidate: candidate({ approvalId: "" }), evidence: evidence() } })).kind).toBe("require_approval");
    expect(pe().evaluateSync(req({ approval: { candidate: candidate({ expiresAt: NaN }), evidence: evidence() } })).kind).toBe("require_approval");
    expect(pe().evaluateSync(req({ approval: { candidate: candidate(), evidence: evidence({ now: NaN }) } })).kind).toBe("require_approval");
    expect(pe().evaluateSync(req({ approval: { candidate: candidate(), evidence: null as unknown as ApprovalEvidence } })).kind).toBe("require_approval");
  });
});

describe("Stage 2/4: orchestrator fail-closed gate (D-4 / S4-D2 behavioral)", () => {
  it("allow_with_approval NEVER executes without onDispatch or approvalId; with onDispatch it commits before execute", async () => {
    const tool: ToolDefinition = {
      name: "write_file",
      description: "w",
      source: "native",
      riskLevel: 2,
      riskClassified: true,
      parameters: { type: "object" },
    };
    const registry = new InMemoryToolRegistry();
    registry.register(tool);
    registry.seal();

    const cases: Array<{ label: string; decision: PermissionDecision; withHook: boolean; expectedStatus: string; shouldExecute: boolean }> = [
      { label: "allow", decision: { kind: "allow", rule: "risk_within_autonomy", reason: "ok" }, withHook: false, expectedStatus: "success", shouldExecute: true },
      { label: "allow_with_approval without onDispatch", decision: { kind: "allow_with_approval", rule: "scoped_approval", reason: "approved", approvalId: "apr-1" }, withHook: false, expectedStatus: "approval_required", shouldExecute: false },
      { label: "allow_with_approval without approvalId", decision: { kind: "allow_with_approval", rule: "scoped_approval", reason: "approved" }, withHook: true, expectedStatus: "approval_required", shouldExecute: false },
      { label: "allow_with_approval with onDispatch + approvalId", decision: { kind: "allow_with_approval", rule: "scoped_approval", reason: "approved", approvalId: "apr-1" }, withHook: true, expectedStatus: "success", shouldExecute: true },
      { label: "require_approval", decision: { kind: "require_approval", rule: "manual_confirmation_required", reason: "need approval" }, withHook: true, expectedStatus: "approval_required", shouldExecute: false },
      { label: "deny", decision: { kind: "deny", rule: "denylist", reason: "denied" }, withHook: true, expectedStatus: "denied", shouldExecute: false },
      { label: "unknown kind", decision: { kind: "future_unknown_kind" as PermissionDecision["kind"], rule: "scoped_approval", reason: "mystery" }, withHook: true, expectedStatus: "approval_required", shouldExecute: false },
    ];

    for (const { label, decision, withHook, expectedStatus, shouldExecute } of cases) {
      const order: string[] = [];
      const execute = vi.fn<ToolExecutor["execute"]>(async () => {
        order.push("execute");
        return { isError: false, content: "ran" };
      });
      const onDispatch = vi.fn((perm: PermissionDecision) => {
        order.push(`onDispatch:${perm.kind}:${perm.approvalId ?? ""}`);
      });
      const stubPe: PermissionEngine = { evaluate: async () => decision };
      const orch = new DefaultToolOrchestrator({
        registry,
        permissions: stubPe,
        executors: { native: { execute } },
        logger: silentLogger,
        dryRun: false,
      });

      const res = await orch.invoke({ toolName: "write_file", args: {}, ...(withHook ? { onDispatch } : {}) });
      expect(res.status, label).toBe(expectedStatus);
      expect(res.executed, label).toBe(shouldExecute);
      expect(execute, label).toHaveBeenCalledTimes(shouldExecute ? 1 : 0);
      expect(onDispatch, label).toHaveBeenCalledTimes(shouldExecute && withHook ? 1 : 0);
      if (shouldExecute && withHook) {
        expect(order, label).toEqual([`onDispatch:${decision.kind}:${decision.approvalId ?? ""}`, "execute"]);
      }
    }
  });
});

describe("Stage 2: byte-identical no-approval behavior (vendored ADR-012 reference, 1200 cases)", () => {
  /** Independent vendored copy of pre-Stage-2 ADR-012 rules. */
  function vendoredPreStage2(policy: { autonomyLevel: AutonomyLevel; allowlist?: string[]; denylist?: string[] }, r: PermissionRequest): PermissionDecision {
    const deny = new Set(policy.denylist ?? []);
    const allow = policy.allowlist ? new Set(policy.allowlist) : undefined;
    if (!r.registered) return { kind: "deny", rule: "unknown_tool", reason: `tool "${r.toolName}" is not registered` };
    if (deny.has(r.toolName)) return { kind: "deny", rule: "denylist", reason: `tool "${r.toolName}" is on the denylist` };
    if (allow && !allow.has(r.toolName)) return { kind: "deny", rule: "not_in_allowlist", reason: `tool "${r.toolName}" is not on the allowlist` };
    if (!r.riskClassified || !isRiskLevel(r.riskLevel)) {
      return { kind: "deny", rule: "unclassified_tool", reason: `tool "${r.toolName}" has no local risk classification; unclassified tools are always denied` };
    }
    if (policy.autonomyLevel === 0) {
      return {
        kind: "require_approval",
        rule: "manual_confirmation_required",
        reason: `autonomy level 0 requires manual confirmation for every tool call (tool risk ${r.riskLevel})`,
        approverHint: "owner",
      };
    }
    if (r.riskLevel <= policy.autonomyLevel) {
      return { kind: "allow", rule: "risk_within_autonomy", reason: `risk level ${r.riskLevel} <= autonomy level ${policy.autonomyLevel}` };
    }
    return { kind: "deny", rule: "risk_exceeds_autonomy", reason: `risk level ${r.riskLevel} exceeds autonomy level ${policy.autonomyLevel}` };
  }

  it("deep-equal for all 1200 ADR-012 cases when request.approval is absent", async () => {
    const lists: Array<{ allow?: string[]; deny?: string[] }> = [
      {},
      { allow: ["t"] },
      { allow: ["other"] },
      { allow: [] },
      { deny: ["t"] },
      { allow: ["t"], deny: ["t"] },
    ];
    let cases = 0;
    for (const l of lists) {
      for (const autonomyLevel of [0, 1, 2, 3, 4] as const) {
        for (const dryRun of [false, true]) {
          const snap = createPolicySnapshot({ autonomyLevel, toolAllowlist: l.allow, toolDenylist: l.deny, dryRun });
          const setup = await createSecuritySetup({ policy: snap, logger: silentLogger, toolTimeoutMs: 1000 });
          for (const riskLevel of [0, 1, 2, 3, 4] as const) {
            for (const riskClassified of [true, false]) {
              for (const registered of [true, false]) {
                const r: PermissionRequest = { toolName: "t", registered, riskLevel, riskClassified, requestedBy: "model", dryRun };
                expect(await setup.permissions.evaluate(r)).toEqual(vendoredPreStage2({ autonomyLevel, allowlist: l.allow, denylist: l.deny }, r));
                cases++;
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(1200);
  });
});

describe("Stage 2: seeded property test (single-field mutations never yield allow_with_approval)", () => {
  function prng(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("500 seeded single-field mutations of candidate/evidence never return allow_with_approval", () => {
    const r = prng(20261224);
    const engine = pe({ approvalMaxRisk: 2 });
    expect(engine.evaluateSync(req()).kind).toBe("allow_with_approval");

    for (let i = 0; i < 500; i++) {
      const c = candidate();
      const e = evidence();
      const which = Math.floor(r() * 8);
      let mutated: PermissionRequest;
      switch (which) {
        case 0: mutated = req({ approval: { candidate: { ...c, state: "PENDING" }, evidence: e } }); break;
        case 1: mutated = req({ approval: { candidate: { ...c, taskId: `t-${i + 2}` }, evidence: e } }); break;
        case 2: mutated = req({ approval: { candidate: { ...c, stepId: `s-${i + 2}` }, evidence: e } }); break;
        case 3: mutated = req({ approval: { candidate: { ...c, attempt: c.attempt + 1 + (i % 5) }, evidence: e } }); break;
        case 4: mutated = req({ approval: { candidate: { ...c, bindingHash: `${(i % 16).toString(16)}${HASH_B.slice(1)}` }, evidence: e } }); break;
        case 5: mutated = req({ approval: { candidate: c, evidence: { ...e, now: c.expiresAt + (i % 1000) } } }); break;
        case 6: mutated = req({ approval: { candidate: c, evidence: { ...e, provenanceLabels: [`simulated:step_${i}`] } } }); break;
        default: mutated = req({ approval: { candidate: c, evidence: { ...e, recomputedBindingHash: null } } }); break;
      }
      expect(engine.evaluateSync(mutated).kind).not.toBe("allow_with_approval");
    }
  });

  it("S2-2 compile-time check: approval-context helpers never return PermissionDecision", () => {
    expectTypeOf<ReturnType<typeof buildAuthorizationRequest>>().not.toMatchTypeOf<PermissionDecision>();
    expectTypeOf<ReturnType<typeof toApprovalContext>>().not.toMatchTypeOf<PermissionDecision>();
  });
});

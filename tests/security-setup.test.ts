/**
 * Stage 0 (P4): shared security setup. Proves the construction path is single,
 * immutable, decision-free, and behavior-preserving (ADR-012 parity).
 */
import { describe, expect, it, vi } from "vitest";
import { loadConfigFromEnv } from "../src/config/schema.js";
import type { AutonomyLevel, RiskLevel } from "../src/core/types.js";
import { silentLogger } from "../src/observability/logger.js";
import { createPolicySnapshot, POLICY_VERSION, type PolicySnapshot } from "../src/security/policy-snapshot.js";
import { createSecuritySetup } from "../src/security/setup.js";
import { PolicyPermissionEngine, type PermissionPolicy, type PermissionRequest } from "../src/tools/permissions.js";
import { RegistrySealedError, type ToolDefinition } from "../src/tools/registry.js";

const tool = (name: string, riskLevel: RiskLevel, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: name,
  parameters: { type: "object", additionalProperties: false },
  riskLevel,
  source: "native",
  ...extra,
});

function snap(over: Partial<{ autonomyLevel: AutonomyLevel; toolAllowlist: string[]; toolDenylist: string[]; dryRun: boolean }> = {}): PolicySnapshot {
  return createPolicySnapshot({ autonomyLevel: 0, dryRun: false, ...over });
}

describe("S0-6 policy snapshot is immutable", () => {
  it("is deep-frozen; mutation attempts throw and change nothing", () => {
    const s = snap({ autonomyLevel: 1, toolAllowlist: ["b", "a", "a"], toolDenylist: ["x"] });
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(s.allowlist)).toBe(true);
    expect(Object.isFrozen(s.denylist)).toBe(true);
    expect(() => {
      (s as { autonomyLevel: number }).autonomyLevel = 4;
    }).toThrow(TypeError);
    expect(() => (s.denylist as string[]).push("y")).toThrow(TypeError);
    expect(() => (s.allowlist as string[]).push("z")).toThrow(TypeError);
    expect(s).toEqual({ policyVersion: POLICY_VERSION, autonomyLevel: 1, allowlist: ["a", "b"], denylist: ["x"], dryRun: false, approvalMaxRisk: 2 });
  });

  it("is a copy: mutating the input lists afterwards has no effect", () => {
    const deny = ["x"];
    const s = createPolicySnapshot({ autonomyLevel: 0, toolDenylist: deny, dryRun: false });
    deny.push("y");
    expect(s.denylist).toEqual(["x"]);
  });

  it("no allowlist → null (unrestricted), default deny list empty", () => {
    expect(snap().allowlist).toBeNull();
    expect(snap().denylist).toEqual([]);
  });
});

describe("S0-6b Permission Engine keeps a defensive copy of its policy", () => {
  it("mutating the caller's policy object after construction does not change decisions", () => {
    const policy: PermissionPolicy = { autonomyLevel: 0, denylist: [] };
    const pe = new PolicyPermissionEngine(policy);
    const req: PermissionRequest = { toolName: "t", registered: true, riskLevel: 0, riskClassified: true, requestedBy: "model", dryRun: false };
    expect(pe.evaluateSync(req).kind).toBe("require_approval");
    policy.autonomyLevel = 4;
    (policy.denylist as string[]).push("t");
    expect(pe.evaluateSync(req).kind).toBe("require_approval");
  });
});

describe("setup object: frozen, decision-free, no authority-raising API", () => {
  it("S0-a exposes exactly the documented members and is frozen", async () => {
    const s = await createSecuritySetup({ policy: snap(), logger: silentLogger, toolTimeoutMs: 1000 });
    expect(Object.keys(s).sort()).toEqual(["orchestrator", "permissions", "policy", "registry", "toolMetadata"]);
    expect(Object.isFrozen(s)).toBe(true);
    expect(() => {
      (s as { policy: PolicySnapshot }).policy = snap({ autonomyLevel: 4 });
    }).toThrow(TypeError);
    // No function-valued member that could change policy (no setAutonomy / elevate / withPolicy ...).
    const fnMembers = Object.entries(s).filter(([, v]) => typeof v === "function").map(([k]) => k);
    expect(fnMembers).toEqual([]);
    for (const k of Object.keys(s.policy)) expect(k).toMatch(/^(policyVersion|autonomyLevel|allowlist|denylist|dryRun|approvalMaxRisk)$/);
  });

  it("S0-b the factory never evaluates a permission request", async () => {
    const ev = vi.spyOn(PolicyPermissionEngine.prototype, "evaluate");
    const evs = vi.spyOn(PolicyPermissionEngine.prototype, "evaluateSync");
    await createSecuritySetup({ policy: snap({ autonomyLevel: 2 }), logger: silentLogger, toolTimeoutMs: 1000, nativeTools: [tool("a", 0), tool("b", 3)] });
    expect(ev).not.toHaveBeenCalled();
    expect(evs).not.toHaveBeenCalled();
    ev.mockRestore();
    evs.mockRestore();
  });

  it("S0-9 displayed autonomy == enforced autonomy (same frozen snapshot)", async () => {
    for (const autonomyLevel of [0, 1] as const) {
      const policy = snap({ autonomyLevel });
      const s = await createSecuritySetup({ policy, logger: silentLogger, toolTimeoutMs: 1000, nativeTools: [tool("r0", 0)] });
      expect(s.policy).toBe(policy); // identity: what the CLI displays is what the engine was built from
      const d = await s.permissions.evaluate({ toolName: "r0", registered: true, riskLevel: 0, riskClassified: true, requestedBy: "model", dryRun: false });
      expect(d.kind).toBe(autonomyLevel === 0 ? "require_approval" : "allow");
    }
  });

  it("S0-8 both entry points derive equal snapshots from the same env", () => {
    const env = { VANTA_AUTONOMY_LEVEL: "2", VANTA_TOOL_DENYLIST: "x,y", VANTA_DRY_RUN: "false" };
    expect(createPolicySnapshot(loadConfigFromEnv(env))).toEqual(createPolicySnapshot(loadConfigFromEnv(env)));
    expect(createPolicySnapshot(loadConfigFromEnv({}))).toEqual({ policyVersion: 1, autonomyLevel: 0, allowlist: null, denylist: [], dryRun: true, approvalMaxRisk: 2 });
  });
});

describe("S0-10 / S0-11 registry sealing and classification", () => {
  it("registry is sealed after setup; register throws; tools preserved", async () => {
    const s = await createSecuritySetup({ policy: snap(), logger: silentLogger, toolTimeoutMs: 1000, nativeTools: [tool("a", 0, { idempotent: true }), tool("b", 2)] });
    expect(() => s.registry.register(tool("late", 0))).toThrow(RegistrySealedError);
    expect(s.registry.list().map((t) => t.name).sort()).toEqual(["a", "b"]);
    expect(s.toolMetadata.get("a")).toEqual({ riskLevel: 0, riskClassified: true, idempotent: true });
    expect(s.toolMetadata.get("b")).toEqual({ riskLevel: 2, riskClassified: true, idempotent: false });
    expect(s.toolMetadata.get("missing")).toBeUndefined();
  });

  it("unclassified MCP-sourced definitions stay unclassified (denied by the engine)", async () => {
    const s = await createSecuritySetup({
      policy: snap({ autonomyLevel: 4 }),
      logger: silentLogger,
      toolTimeoutMs: 1000,
      nativeTools: [tool("u", 4, { source: "mcp", riskClassified: false })],
    });
    expect(s.toolMetadata.get("u")?.riskClassified).toBe(false);
    const r = await s.orchestrator.invoke({ toolName: "u", args: {} });
    expect(r.status).toBe("denied");
  });

  it("mcpServers without a gateway is refused", async () => {
    await expect(
      createSecuritySetup({ policy: snap(), logger: silentLogger, toolTimeoutMs: 1000, mcpServers: [{ id: "x", transport: { kind: "custom", create: () => { throw new Error("no"); } } }] }),
    ).rejects.toThrow(/without an mcpGateway/);
  });
});

describe("S0-12 dry-run comes only from the snapshot and never bypasses policy", () => {
  it("dryRun snapshot → risk>0 tool simulated (executor not called); dryRun off → executed", async () => {
    for (const dryRun of [true, false]) {
      const calls: string[] = [];
      const s = await createSecuritySetup({
        policy: snap({ autonomyLevel: 1, dryRun }),
        logger: silentLogger,
        toolTimeoutMs: 1000,
        nativeTools: [tool("w", 1)],
        nativeExecutor: { async execute(t) { calls.push(t.name); return { isError: false, content: "ok" }; } },
      });
      const r = await s.orchestrator.invoke({ toolName: "w", args: {} });
      expect(r.status).toBe(dryRun ? "dry_run_simulated" : "success");
      expect(calls).toEqual(dryRun ? [] : ["w"]);
    }
  });

  it("dry-run at autonomy 0 still requires approval (policy first)", async () => {
    const s = await createSecuritySetup({ policy: snap({ autonomyLevel: 0, dryRun: true }), logger: silentLogger, toolTimeoutMs: 1000, nativeTools: [tool("w", 1)] });
    expect((await s.orchestrator.invoke({ toolName: "w", args: {} })).status).toBe("approval_required");
  });
});

describe("S0-7 full ADR-012 parity matrix: setup-built engine == directly built engine", () => {
  const lists: Array<{ name: string; allow?: string[]; deny?: string[] }> = [
    { name: "none" },
    { name: "allow-incl", allow: ["t"] },
    { name: "allow-excl", allow: ["other"] },
    { name: "allow-empty", allow: [] },
    { name: "deny", deny: ["t"] },
    { name: "allow+deny", allow: ["t"], deny: ["t"] },
  ];
  it("identical decisions for autonomy 0-4 × risk 0-4 × classified × registered × allow/deny lists × dryRun", async () => {
    let cases = 0;
    for (const l of lists) {
      for (const autonomyLevel of [0, 1, 2, 3, 4] as const) {
        for (const dryRun of [false, true]) {
          const policy = snap({ autonomyLevel, toolAllowlist: l.allow, toolDenylist: l.deny, dryRun });
          const s = await createSecuritySetup({ policy, logger: silentLogger, toolTimeoutMs: 1000 });
          const direct = new PolicyPermissionEngine({ autonomyLevel, allowlist: l.allow, denylist: l.deny });
          for (const riskLevel of [0, 1, 2, 3, 4] as const) {
            for (const riskClassified of [true, false]) {
              for (const registered of [true, false]) {
                const req: PermissionRequest = { toolName: "t", registered, riskLevel, riskClassified, requestedBy: "model", dryRun };
                expect(await s.permissions.evaluate(req), `${l.name} a${autonomyLevel} r${riskLevel} c${riskClassified} reg${registered} dry${dryRun}`).toEqual(await direct.evaluate(req));
                cases++;
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(6 * 5 * 2 * 5 * 2 * 2);
  });

  it("spot-checks the ADR-012 rules through the setup (not just parity)", async () => {
    const ev = async (a: AutonomyLevel, risk: RiskLevel, o: Partial<PermissionRequest> = {}, l: { allow?: string[]; deny?: string[] } = {}) => {
      const s = await createSecuritySetup({ policy: snap({ autonomyLevel: a, toolAllowlist: l.allow, toolDenylist: l.deny }), logger: silentLogger, toolTimeoutMs: 1000 });
      return (await s.permissions.evaluate({ toolName: "t", registered: true, riskLevel: risk, riskClassified: true, requestedBy: "model", dryRun: false, ...o })).rule;
    };
    expect(await ev(4, 0, { registered: false })).toBe("unknown_tool");
    expect(await ev(4, 0, {}, { allow: ["t"], deny: ["t"] })).toBe("denylist");
    expect(await ev(4, 0, {}, { allow: [] })).toBe("not_in_allowlist");
    expect(await ev(4, 0, { riskClassified: false })).toBe("unclassified_tool");
    expect(await ev(0, 0)).toBe("manual_confirmation_required");
    expect(await ev(2, 2)).toBe("risk_within_autonomy");
    expect(await ev(2, 3)).toBe("risk_exceeds_autonomy");
  });
});

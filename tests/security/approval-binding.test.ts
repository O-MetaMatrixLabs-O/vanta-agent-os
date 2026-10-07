/** Stage 1: approval envelope + binding hash (B-1…B-7). */
import { describe, expect, expectTypeOf, it } from "vitest";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { policyFingerprint, policyProjection } from "../../src/security/policy-fingerprint.js";
import {
  ApprovalBindingError,
  approvalEnvelope,
  bindingHash,
  newRequestNonce,
  type ApprovalEnvelope,
  type ApprovalEnvelopeInput,
  type ApprovalToolIdentity,
  type RequestNonce,
} from "../../src/security/approval-types.js";
import { CanonicalizationError, parseStrictJson } from "../../src/security/canonicalization.js";
import { DOMAIN, domainHash } from "../../src/security/hashing.js";
import type { ToolDefinition } from "../../src/tools/registry.js";

const tool: ToolDefinition = {
  name: "write_file", description: "w", source: "mcp", mcpServerId: "fs-local", mcpToolName: "write_file",
  riskLevel: 2, riskClassified: true, idempotent: false,
  parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
};
const native: ToolDefinition = { ...tool, source: "native", mcpServerId: undefined, mcpToolName: undefined };
const pf = (t: ToolDefinition = tool, autonomy: 0 | 1 = 0) =>
  policyFingerprint(policyProjection({ policy: createPolicySnapshot({ autonomyLevel: autonomy, dryRun: false }), tool: t, approvalMaxRisk: 2 }));
const input = (o: Partial<ApprovalEnvelopeInput> = {}): ApprovalEnvelopeInput => ({
  taskId: "t-1", stepId: "write", attempt: 1, tool,
  args: { path: "/tmp/a", content: "hi" },
  provenance: { path: ["task_definition"], content: ["model_output:draft"] },
  policyFingerprint: pf(), requestNonce: "4f1c2a9e0b7d6c35" as RequestNonce, ...o,
});
const h = (o: Partial<ApprovalEnvelopeInput> = {}) => bindingHash(approvalEnvelope(input(o)));
const base = h();
const P2 = { path: ["task_definition"], content: ["model_output:draft"] } as const;

describe("binding isolation", () => {
  it("B-1 each envelope field changed in isolation → different bindingHash", () => {
    const e = approvalEnvelope(input());
    const muts: Record<string, string> = {
      taskId: h({ taskId: "t-2" }),
      stepId: h({ stepId: "write2" }),
      attempt: h({ attempt: 2 }),
      toolName: h({ tool: { ...tool, name: "write_file2" } }),
      source: h({ tool: native }),
      serverId: h({ tool: { ...tool, mcpServerId: "fs-other" } }),
      serverToolName: h({ tool: { ...tool, mcpToolName: "wf" } }),
      schemaHash: h({ tool: { ...tool, parameters: { type: "object", properties: { path: { type: "string" } } } } }),
      argPath: h({ args: { path: "/tmp/b", content: "hi" } }),
      argContent: h({ args: { path: "/tmp/a", content: "hi " } }),
      argAdded: h({ args: { path: "/tmp/a", content: "hi", mode: "w" }, provenance: { ...P2, mode: ["task_definition"] } }),
      argRemoved: h({ args: { path: "/tmp/a" }, provenance: { path: ["task_definition"] } }),
      argNullVsMissing: h({ args: { path: "/tmp/a", content: null }, provenance: P2 }),
      riskLevel: h({ tool: { ...tool, riskLevel: 3 } }),
      idempotent: h({ tool: { ...tool, idempotent: true } }),
      policyFingerprint: h({ policyFingerprint: pf(tool, 1) }),
      provenancePath: h({ provenance: { path: ["human_input"], content: ["model_output:draft"] } }),
      provenanceContent: h({ provenance: { path: ["task_definition"], content: ["tool_output:draft"] } }),
      provenanceExtraLabel: h({ provenance: { path: ["task_definition"], content: ["model_output:draft", "simulated:draft"] } }),
      nonce: h({ requestNonce: "4f1c2a9e0b7d6c36" as RequestNonce }),
      protocol: domainHash(DOMAIN.approval, { ...e, protocol: "vanta-approval-x" }),
      version: domainHash(DOMAIN.approval, { ...e, version: 2 }),
    };
    expect(domainHash(DOMAIN.approval, { ...e })).toBe(base);
    for (const [k, v] of Object.entries(muts)) expect(v, k).not.toBe(base);
    expect(new Set(Object.values(muts)).size).toBe(Object.keys(muts).length);
  });

  it("B-2 equivalent formatting (key order, number forms) → same bindingHash", () => {
    expect(h({ args: { content: "hi", path: "/tmp/a" } })).toBe(base);
    expect(h({ provenance: { content: ["model_output:draft", "model_output:draft"], path: ["task_definition"] } })).toBe(base);
    const n = { args: { path: "/tmp/a", content: 1 } };
    expect(h({ args: parseStrictJson('{"content":1.0,"path":"/tmp/a"}') as Record<string, unknown> })).toBe(h(n));
    expect(h({ args: parseStrictJson('{"path":"/tmp/a","content":1e0}') as Record<string, unknown> })).toBe(h(n));
    expect(h({ args: { path: "/tmp/a", content: -0 } })).toBe(h({ args: { path: "/tmp/a", content: 0 } }));
  });

  it("B-3 builder rejects invalid input with ApprovalBindingError", () => {
    const bad: [string, Partial<ApprovalEnvelopeInput> | Record<string, unknown>][] = [
      ["empty taskId", { taskId: "" }], ["empty stepId", { stepId: "" }],
      ["attempt 0", { attempt: 0 }], ["attempt -1", { attempt: -1 }], ["attempt 1.5", { attempt: 1.5 }], ["attempt '1'", { attempt: "1" }],
      ["$fromStep", { args: { path: { $fromStep: "s" }, content: "x" } }],
      ["nested $fromStep", { args: { path: [{ $fromStep: "s" }], content: "x" } }],
      ["prov keys ≠ args", { provenance: { path: ["task_definition"] } }],
      ["prov extra key", { provenance: { ...P2, extra: ["human_input"] } }],
      ["invalid label", { provenance: { path: ["anything"], content: ["human_input"] } }],
      ["empty labels", { provenance: { path: [], content: ["human_input"] } }],
      ["* taskId", { taskId: "*" }], ["* stepId", { stepId: "*" }], ["* tool name", { tool: { ...tool, name: "*" } }],
      ["* serverId", { tool: { ...tool, mcpServerId: "*" } }],
      ["MCP without serverId", { tool: { ...tool, mcpServerId: undefined } }],
      ["native with MCP identity", { tool: { ...tool, source: "native" } }],
      ["bad fingerprint", { policyFingerprint: "x" }], ["bad nonce", { requestNonce: "ABC" }],
      ["args not object", { args: [] }],
      ["unknown key", { riskLevel: 0 }], ["unknown key 2", { wildcard: true }],
    ];
    for (const [name, o] of bad) expect(() => approvalEnvelope({ ...input(), ...o } as ApprovalEnvelopeInput), name).toThrow(ApprovalBindingError);
  });

  it("B-3b unrepresentable args → not approvable (typed error); no lossy fallback", () => {
    for (const args of [{ path: 2 ** 60, content: "x" }, { path: NaN, content: "x" }, { path: "\ud800", content: "x" }, { path: new Date(), content: "x" }])
      expect(() => approvalEnvelope(input({ args }))).toThrow(CanonicalizationError);
  });

  it("B-4 envelope is deep-frozen, mutation throws, detached from caller args", () => {
    const args = { path: "/tmp/a", content: "hi" };
    const e = approvalEnvelope(input({ args }));
    args.path = "/etc/passwd";
    expect(e.args).toEqual({ path: "/tmp/a", content: "hi" });
    for (const o of [e, e.args, e.tool, e.step, e.task, e.provenance, e.provenance.path]) expect(Object.isFrozen(o)).toBe(true);
    expect(() => { (e.args as Record<string, unknown>).path = "/x"; }).toThrow(TypeError);
    expect(() => { (e as { attempt?: number }).attempt = 9; }).toThrow(TypeError);
    expect(bindingHash(e)).toBe(base);
  });

  it("B-5 risk/idempotent come from the ToolDefinition; no caller override parameter exists", () => {
    const e = approvalEnvelope(input());
    expect(e.riskLevel).toBe(2);
    expect(e.idempotent).toBe(false);
    expectTypeOf<ApprovalEnvelopeInput>().not.toHaveProperty("riskLevel");
    expectTypeOf<ApprovalEnvelopeInput>().not.toHaveProperty("idempotent");
    expect(() => approvalEnvelope({ ...input(), riskLevel: 0, idempotent: true } as never)).toThrow(ApprovalBindingError);
  });

  it("B-6 type: every envelope key required; no string index on identity", () => {
    type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];
    expectTypeOf<RequiredKeys<ApprovalEnvelope>>().toEqualTypeOf<keyof ApprovalEnvelope>();
    expectTypeOf<RequiredKeys<ApprovalToolIdentity>>().toEqualTypeOf<keyof ApprovalToolIdentity>();
    expectTypeOf<string extends keyof ApprovalToolIdentity ? true : false>().toEqualTypeOf<false>();
    expectTypeOf<string extends keyof ApprovalEnvelope ? true : false>().toEqualTypeOf<false>();
  });

  it("B-7 nonce: 16 lowercase hex; two calls differ; injected RNG is deterministic", () => {
    let seed = 1;
    const rng = (n: number) => Uint8Array.from({ length: n }, () => (seed = (seed * 1103515245 + 12345) & 0xff));
    const a = newRequestNonce(rng), b = newRequestNonce(rng);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
    expect(newRequestNonce(() => new Uint8Array([0x4f, 0x1c, 0x2a, 0x9e, 0x0b, 0x7d, 0x6c, 0x35]))).toBe("4f1c2a9e0b7d6c35");
    expect(newRequestNonce()).not.toBe(newRequestNonce());
    expect(() => newRequestNonce(() => new Uint8Array(4))).toThrow(ApprovalBindingError);
  });
});

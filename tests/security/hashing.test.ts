/** Stage 1: domain-separated hashing + frozen vectors (H-1…H-7). */
import { describe, expect, it } from "vitest";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { policyFingerprint, policyProjection } from "../../src/security/policy-fingerprint.js";
import { approvalEnvelope, bindingHash, schemaHash, type RequestNonce } from "../../src/security/approval-types.js";
import { DOMAIN, domainHash, domainPrefix, isSha256Hex } from "../../src/security/hashing.js";
import type { ToolDefinition } from "../../src/tools/registry.js";

/** ADR-017 rev 3 §5.6 worked-example inputs. Changing a frozen vector requires an ADR. */
export const FROZEN = {
  schemaHash: "f928ae8cd99aed50e12bcb0d5026a5f29cf7bee12c7f58de4cb9fad305fcbec4",
  policyFingerprint: "fc406328ab2523725187e07c8cd4f719f2edfcdb4af6e73527577bbf06397421",
  bindingHash: "1576c5f3ca50084668a24699e5d33a737ae6978cc87a256a6106122a6a3d41c3",
} as const;

const tool: ToolDefinition = {
  name: "write_file",
  description: "write a file",
  source: "mcp",
  mcpServerId: "fs-local",
  mcpToolName: "write_file",
  riskLevel: 2,
  riskClassified: true,
  idempotent: false,
  parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
};
const policy = createPolicySnapshot({ autonomyLevel: 0, dryRun: false });

describe("domain separation", () => {
  it("H-1 exact prefix bytes per tag", () => {
    expect(Buffer.from(domainPrefix(DOMAIN.approval)).toString("hex")).toBe("76616e74612d617070726f76616c2d76310a");
    expect(Buffer.from(domainPrefix(DOMAIN.schema)).toString()).toBe("vanta-schema-v1\n");
    expect(Buffer.from(domainPrefix(DOMAIN.policy)).toString()).toBe("vanta-policy-v1\n");
    expect(Object.values(DOMAIN).sort()).toEqual(["vanta-approval-v1", "vanta-policy-v1", "vanta-schema-v1"]);
  });

  it("H-2 same value under different tags → different hashes; unknown tag refused", () => {
    const v = { a: 1 };
    const hs = Object.values(DOMAIN).map((t) => domainHash(t, v));
    expect(new Set(hs).size).toBe(3);
    expect(() => domainHash("vanta-other-v1" as never, v)).toThrow(/unknown hash domain/);
  });

  it("H-6 output is lowercase 64-hex", () => {
    expect(isSha256Hex(domainHash(DOMAIN.schema, {}))).toBe(true);
    expect(isSha256Hex("A".repeat(64))).toBe(false);
  });
});

describe("frozen vectors (ADR-017 §5.6)", () => {
  it("H-3 schemaHash", () => {
    expect(schemaHash(tool.parameters)).toBe(FROZEN.schemaHash);
  });

  it("H-4 policyFingerprint", () => {
    expect(policyFingerprint(policyProjection({ policy, tool, approvalMaxRisk: 2 }))).toBe(FROZEN.policyFingerprint);
  });

  it("H-5 bindingHash (SA-20), end to end through the builders", () => {
    const pf = policyFingerprint(policyProjection({ policy, tool, approvalMaxRisk: 2 }));
    const e = approvalEnvelope({
      taskId: "t-mywpiww0-1a2b3c4d",
      stepId: "write",
      attempt: 1,
      tool,
      args: { path: "/home/matt/notes.txt", content: "Meeting moved to 3pm" },
      provenance: { content: ["model_output:draft"], path: ["task_definition"] },
      policyFingerprint: pf,
      requestNonce: "4f1c2a9e0b7d6c35" as RequestNonce,
    });
    expect(bindingHash(e)).toBe(FROZEN.bindingHash);
  });

  it("H-7 protocol / version change → different hash", () => {
    const pf = policyFingerprint(policyProjection({ policy, tool, approvalMaxRisk: 2 }));
    const e = approvalEnvelope({ taskId: "t", stepId: "s", attempt: 1, tool, args: {}, provenance: {}, policyFingerprint: pf, requestNonce: "0000000000000000" as RequestNonce });
    const base = bindingHash(e);
    expect(domainHash(DOMAIN.approval, { ...e, version: 2 })).not.toBe(base);
    expect(domainHash(DOMAIN.approval, { ...e, protocol: "vanta-approval-x" })).not.toBe(base);
  });
});

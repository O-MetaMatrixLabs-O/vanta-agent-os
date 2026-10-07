/** Stage 1: provenance representation + binding (V-1…V-8). No enforcement in Stage 1. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApprovalBindingError, approvalEnvelope, bindingHash, hasSimulatedOrigin, isOriginLabel, normalizeLabels, provenanceFor,
  type ProvenanceMap, type RequestNonce,
} from "../../src/security/approval-types.js";
import type { ToolDefinition } from "../../src/tools/registry.js";

const kinds: Record<string, "model" | "tool"> = { draft: "model", fetch: "tool", sim: "tool" };
const prov = (rawArgs: Record<string, unknown>) =>
  provenanceFor({ rawArgs, stepKinds: (s) => kinds[s]!, simulated: (s) => s === "sim" });

describe("provenance", () => {
  it("V-1 literal → task_definition", () => {
    expect(prov({ a: "x", b: { nested: 1 }, c: { $fromStep: "draft", extra: 1 } })).toEqual({ a: ["task_definition"], b: ["task_definition"], c: ["task_definition"] });
  });
  it("V-2 model step → model_output:s", () => {
    expect(prov({ a: { $fromStep: "draft" } })).toEqual({ a: ["model_output:draft"] });
  });
  it("V-3 tool step → tool_output:s", () => {
    expect(prov({ a: { $fromStep: "fetch" } })).toEqual({ a: ["tool_output:fetch"] });
  });
  it("V-4 simulated step → +simulated:s; hasSimulatedOrigin true", () => {
    const p = prov({ a: { $fromStep: "sim" }, b: "x" });
    expect(p.a).toEqual(["simulated:sim", "tool_output:sim"]);
    expect(hasSimulatedOrigin(p)).toBe(true);
    expect(hasSimulatedOrigin(prov({ a: { $fromStep: "draft" }, b: "x" }))).toBe(false);
  });
  it("V-5 mixed args → per-key sorted labels; frozen; covers exactly the arg keys", () => {
    const p = prov({ lit: 1, m: { $fromStep: "draft" }, t: { $fromStep: "fetch" }, s: { $fromStep: "sim" } });
    expect(p).toEqual({ lit: ["task_definition"], m: ["model_output:draft"], t: ["tool_output:fetch"], s: ["simulated:sim", "tool_output:sim"] });
    expect(Object.isFrozen(p) && Object.isFrozen(p.lit)).toBe(true);
  });
  it("V-6 labels sorted and de-duplicated; invalid rejected", () => {
    expect(normalizeLabels(["tool_output:b", "human_input", "tool_output:b", "external_untrusted"])).toEqual(["external_untrusted", "human_input", "tool_output:b"]);
    for (const l of ["", "model_output:", "model_output:a b", "simulated", "Human_input", "tool_output:" + "x".repeat(65)]) {
      expect(isOriginLabel(l)).toBe(false);
      expect(() => normalizeLabels([l])).toThrow(ApprovalBindingError);
    }
  });
  it("V-7 provenance change → binding change", () => {
    const tool: ToolDefinition = { name: "n", description: "", source: "native", riskLevel: 1, parameters: { type: "object" } };
    const bh = (provenance: ProvenanceMap) =>
      bindingHash(approvalEnvelope({ taskId: "t", stepId: "s", attempt: 1, tool, args: { a: "x" }, provenance, policyFingerprint: "0".repeat(64) as never, requestNonce: "0".repeat(16) as RequestNonce }));
    const real = bh(prov({ a: { $fromStep: "fetch" } }));
    expect(bh(prov({ a: { $fromStep: "sim" } }))).not.toBe(real);
    expect(bh(prov({ a: { $fromStep: "draft" } }))).not.toBe(real);
    expect(bh(prov({ a: "literal" }))).not.toBe(real);
  });
  it("V-8 no modelGenerated identifier anywhere in src/ (static)", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    for (const f of walk(join(__dirname, "..", "..", "src"))) expect(readFileSync(f, "utf8"), f).not.toMatch(/modelGenerated/);
  });
});

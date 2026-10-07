import { describe, expect, it } from "vitest";
import { createLogger, createMemorySink, redactValue } from "../src/observability/logger.js";

describe("structured logging + redaction", () => {
  it("emits spec fields and redacts args / secret-looking values", () => {
    const { sink, entries } = createMemorySink();
    const log = createLogger({ level: "info", sink }).child({ sessionId: "s1" });
    log.info("tool.invocation", {
      model: "ollama:llama3.2",
      tool: "get_time",
      args: { timezone: "UTC", api_key: "abc", nested: { note: "Bearer abc.def.ghi" } },
      permissionDecision: "allow",
      status: "success",
      latencyMs: 3,
      error: "token ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa leaked",
    });
    log.debug("dropped");
    expect(entries).toHaveLength(1);
    const e = entries[0]!;
    expect(e).toMatchObject({
      level: "info",
      event: "tool.invocation",
      sessionId: "s1",
      model: "ollama:llama3.2",
      tool: "get_time",
      permissionDecision: "allow",
      status: "success",
      latencyMs: 3,
      args: { timezone: "UTC", api_key: "[REDACTED]", nested: { note: "[REDACTED]" } },
    });
    expect(e.error).not.toContain("ghp_");
    expect(Date.parse(e.timestamp)).not.toBeNaN();
  });

  it("redacts token-suffixed keys but keeps usage counters", () => {
    const out = redactValue({ token: "a", accessToken: "b", auth_token: "c", promptTokens: 12, completionTokens: 3 });
    expect(out).toEqual({ token: "[REDACTED]", accessToken: "[REDACTED]", auth_token: "[REDACTED]", promptTokens: 12, completionTokens: 3 });
  });

  it("truncates very long strings and redacts inside arrays", () => {
    const out = redactValue({ list: ["sk-abcdefghijklmnopqrstuvwxyz", "x".repeat(5000)] }) as { list: string[] };
    expect(out.list[0]).toBe("[REDACTED]");
    expect(out.list[1]!.length).toBeLessThan(2100);
  });
});

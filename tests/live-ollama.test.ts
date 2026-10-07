/**
 * Opt-in live test against a real Ollama. Skipped unless VANTA_LIVE_OLLAMA=1.
 *   VANTA_LIVE_OLLAMA=1 VANTA_MODEL_NAME=qwen2.5:3b npm run test:live
 */
import { describe, expect, it } from "vitest";
import { loadConfigFromEnv } from "../src/config/schema.js";
import { VantaRuntime } from "../src/core/runtime.js";
import { timeServerStdioConfig } from "../src/mcp/servers/time-server-config.js";
import { OllamaProvider } from "../src/model/providers/ollama.js";
import { createHarness } from "./helpers/fakes.js";

const live = process.env.VANTA_LIVE_OLLAMA === "1";

describe.skipIf(!live)("live Ollama (opt-in)", () => {
  const cfg = loadConfigFromEnv();
  const model = new OllamaProvider({ baseUrl: cfg.modelEndpoint, model: cfg.modelName, timeoutMs: cfg.modelTimeoutMs });

  it("answers a plain prompt", async () => {
    const h = createHarness();
    const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn(
      "Reply with the single word: pong",
      { toolsEnabled: false },
    );
    expect(res.response.length).toBeGreaterThan(0);
  }, 300_000);

  it("can use get_time via MCP", async () => {
    const h = createHarness({ timeoutMs: 10_000, policy: { autonomyLevel: 1 } }); // explicit elevation (test-only)
    const sc = timeServerStdioConfig();
    await h.gateway.connect(sc);
    await h.gateway.registerTools(sc.id, h.registry);
    try {
      const res = await new VantaRuntime({ model, registry: h.registry, orchestrator: h.orchestrator }).runTurn(
        "Use the get_time tool to tell me the current time in UTC.",
      );
      expect(res.response.length).toBeGreaterThan(0);
    } finally {
      await h.gateway.close();
    }
  }, 300_000);
});

import { afterEach, describe, expect, it } from "vitest";
import { SdkMcpGateway } from "../src/mcp/client.js";
import { createTimeServer, GET_TIME_TOOL, TIME_SERVER_ID } from "../src/mcp/servers/time-server.js";
import { timeServerStdioConfig } from "../src/mcp/servers/time-server-config.js";
import { InMemoryToolRegistry } from "../src/tools/registry.js";
import { connectInMemory } from "./helpers/fakes.js";
import { createFaultyServer } from "./fixtures/faulty-server.js";

describe("[2] MCP tool discovery", () => {
  let gateway: SdkMcpGateway;
  afterEach(async () => {
    await gateway?.close();
  });

  it("enumerates in-repo server tools into the registry with schema + risk (in-memory transport)", async () => {
    gateway = new SdkMcpGateway();
    await connectInMemory(gateway, TIME_SERVER_ID, createTimeServer(), { [GET_TIME_TOOL]: 0 });
    const registry = new InMemoryToolRegistry();
    const tools = await gateway.registerTools(TIME_SERVER_ID, registry);

    expect(tools.map((t) => t.name)).toEqual([GET_TIME_TOOL]);
    const def = registry.get(GET_TIME_TOOL)!;
    expect(def).toMatchObject({
      source: "mcp",
      mcpServerId: TIME_SERVER_ID,
      mcpToolName: GET_TIME_TOOL,
      riskLevel: 0,
    });
    expect(def.parameters).toMatchObject({ type: "object", properties: { timezone: { type: "string" } } });
    expect(def.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("assigns LEVEL 4 to MCP tools without a local classification (fail closed)", async () => {
    gateway = new SdkMcpGateway();
    await connectInMemory(gateway, "faulty", createFaultyServer(), {});
    const tools = await gateway.listTools("faulty");
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((t) => t.riskLevel === 4)).toBe(true);
  });

  it("spawns the in-repo server over stdio and discovers get_time", async () => {
    gateway = new SdkMcpGateway();
    const cfg = timeServerStdioConfig();
    await gateway.connect(cfg);
    const tools = await gateway.listTools(cfg.id);
    expect(tools.map((t) => [t.name, t.riskLevel])).toEqual([[GET_TIME_TOOL, 0]]);
    const res = await gateway.callTool({ serverId: cfg.id, toolName: GET_TIME_TOOL, args: { timezone: "UTC" } });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.content)).toMatchObject({ timezone: "UTC" });
  }, 20_000);
});

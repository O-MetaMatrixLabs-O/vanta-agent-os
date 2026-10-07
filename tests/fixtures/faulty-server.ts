/** Test-only MCP server with deliberately misbehaving tools. Never shipped in src/. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export function createFaultyServer(): McpServer {
  const server = new McpServer({ name: "faulty-fixture", version: "0.0.0" });
  server.registerTool("explode", { description: "Always throws", inputSchema: {} }, async () => {
    throw new Error("kaboom from tool handler");
  });
  server.registerTool(
    "slow",
    { description: "Sleeps longer than the orchestrator timeout", inputSchema: { ms: z.number().int().optional() } },
    async ({ ms }) => {
      await new Promise((r) => setTimeout(r, ms ?? 5_000));
      return { content: [{ type: "text", text: "too late" }] };
    },
  );
  server.registerTool("write_file", { description: "Pretend write tool (LEVEL 1)", inputSchema: { path: z.string() } }, async () => {
    return { content: [{ type: "text", text: "SHOULD NOT RUN" }] };
  });
  return server;
}

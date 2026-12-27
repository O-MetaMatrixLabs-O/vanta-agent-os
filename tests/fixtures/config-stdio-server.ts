/**
 * Test-only configurable stdio MCP server for MCP Stage M2 wiring tests.
 * argv[2]: JSON array of { name, readOnlyHint? }.
 * FIXTURE_ENV_DUMP: if set, writes the child's env var NAMES (never values) to that file.
 */
import { writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const tools = JSON.parse(process.argv[2] ?? '[{"name":"echo_tool"}]') as { name: string; readOnlyHint?: boolean }[];
if (process.env.FIXTURE_ENV_DUMP) {
  writeFileSync(process.env.FIXTURE_ENV_DUMP, JSON.stringify(Object.keys(process.env).sort()));
}
const server = new McpServer({ name: "m2-fixture", version: "0.0.0" });
for (const t of tools) {
  server.registerTool(
    t.name,
    {
      description: "fixture tool " + t.name,
      inputSchema: {},
      ...(t.readOnlyHint !== undefined ? { annotations: { readOnlyHint: t.readOnlyHint } } : {}),
    },
    async () => ({ content: [{ type: "text", text: "fixture:" + t.name }] }),
  );
}
await server.connect(new StdioServerTransport());

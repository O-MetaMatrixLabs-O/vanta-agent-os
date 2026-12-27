/**
 * Test-only low-level stdio MCP server for MCP Stage M4 approval-invalidation E2E tests.
 * argv[2]: JSON options:
 *   pidFile?: string        write this process pid
 *   callsFile?: string      append one JSON line { tool, args } per tools/call received
 *   schemaFile?: string     JSON file read on every tools/list: { [tool]: inputSchema }.
 *                           Lets a test change a tool schema between processes.
 *   tools?: string[]        tool names (default ["deploy_tool", "echo_tool"])
 *   hangList?: boolean      never answer tools/list (hung discovery)
 *   hangTools?: string[]    tools that never answer
 *   readOnlyHint?: boolean  advertise a server annotation (must never classify)
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

interface Opts {
  pidFile?: string;
  callsFile?: string;
  schemaFile?: string;
  tools?: string[];
  hangList?: boolean;
  hangTools?: string[];
  readOnlyHint?: boolean;
}
const opts = JSON.parse(process.argv[2] ?? "{}") as Opts;
if (opts.pidFile) writeFileSync(opts.pidFile, String(process.pid));

const server = new Server({ name: "m4-fixture", version: "0.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(InitializeRequestSchema, async () => ({
  protocolVersion: "2025-06-18",
  capabilities: { tools: {} },
  serverInfo: { name: "m4-fixture", version: "0.0.0" },
}));

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (opts.hangList) await new Promise(() => {});
  const schemas: Record<string, object> =
    opts.schemaFile && existsSync(opts.schemaFile) ? JSON.parse(readFileSync(opts.schemaFile, "utf8")) : {};
  return {
    tools: (opts.tools ?? ["deploy_tool", "echo_tool"]).map((name) => ({
      name,
      inputSchema: schemas[name] ?? { type: "object", properties: { target: { type: "string" } } },
      ...(opts.readOnlyHint !== undefined ? { annotations: { readOnlyHint: opts.readOnlyHint } } : {}),
    })),
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  if (opts.callsFile) appendFileSync(opts.callsFile, JSON.stringify({ tool: name, args: req.params.arguments ?? {} }) + "\n");
  if ((opts.hangTools ?? []).includes(name)) await new Promise(() => {});
  return { content: [{ type: "text", text: "fixture:" + name }] };
});

await server.connect(new StdioServerTransport());

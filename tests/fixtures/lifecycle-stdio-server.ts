/**
 * Test-only low-level stdio MCP server for MCP Stage M3 lifecycle tests.
 * argv[2]: JSON options:
 *   pidFile?: string            write this process pid
 *   hangInitialize?: boolean    never answer initialize
 *   ignoreSigterm?: boolean     ignore SIGTERM (forces SIGKILL path)
 *   tools?: string[]            tool names (single page)
 *   pages?: number              number of tools/list pages (1 tool each)
 *   cursorLoop?: boolean        always return the same nextCursor
 *   hangTools?: string[]        tools that never answer
 *   bigOutput?: number          output size in bytes for tool "big"
 *   concurrencyFile?: string    record max concurrent tool calls
 *   stderrText?: string         text written to stderr at startup
 *   delayMs?: number            delay for normal tool calls
 */
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

interface Opts {
  pidFile?: string;
  hangInitialize?: boolean;
  ignoreSigterm?: boolean;
  tools?: string[];
  pages?: number;
  cursorLoop?: boolean;
  hangTools?: string[];
  bigOutput?: number;
  concurrencyFile?: string;
  stderrText?: string;
  delayMs?: number;
}
const opts = JSON.parse(process.argv[2] ?? "{}") as Opts;
if (opts.pidFile) writeFileSync(opts.pidFile, String(process.pid));
if (opts.ignoreSigterm) process.on("SIGTERM", () => {});
if (opts.stderrText) process.stderr.write(opts.stderrText + "\n");

let active = 0;
let maxActive = 0;

const server = new Server({ name: "m3-fixture", version: "0.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(InitializeRequestSchema, async () => {
  if (opts.hangInitialize) await new Promise(() => {});
  return {
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "m3-fixture", version: "0.0.0" },
  };
});

server.setRequestHandler(ListToolsRequestSchema, async (req) => {
  const schema = { type: "object" as const, properties: {} };
  if (opts.cursorLoop) return { tools: [{ name: "loop_tool", inputSchema: schema }], nextCursor: "same" };
  if (opts.pages !== undefined) {
    const idx = req.params?.cursor ? Number(req.params.cursor) : 0;
    const more = idx + 1 < opts.pages;
    return { tools: [{ name: "page_tool_" + idx, inputSchema: schema }], ...(more ? { nextCursor: String(idx + 1) } : {}) };
  }
  return { tools: (opts.tools ?? ["echo_tool"]).map((name) => ({ name, inputSchema: schema })) };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  active++;
  maxActive = Math.max(maxActive, active);
  if (opts.concurrencyFile) writeFileSync(opts.concurrencyFile, String(maxActive));
  try {
    if ((opts.hangTools ?? []).includes(name)) await new Promise(() => {});
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (name === "big" && opts.bigOutput) return { content: [{ type: "text", text: "x".repeat(opts.bigOutput) }] };
    return { content: [{ type: "text", text: "fixture:" + name }] };
  } finally {
    active--;
  }
});

await server.connect(new StdioServerTransport());

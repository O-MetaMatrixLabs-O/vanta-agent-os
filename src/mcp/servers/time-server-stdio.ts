/**
 * Stdio entry for the in-repo time MCP server. Spawned by the gateway as a
 * child process. Writes nothing to stdout except MCP protocol frames.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createTimeServer } from "./time-server.js";

const server = createTimeServer();
await server.connect(new StdioServerTransport());

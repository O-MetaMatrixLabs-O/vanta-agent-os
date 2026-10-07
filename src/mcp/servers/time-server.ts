/**
 * In-repo, read-only MCP server (ADR-009): exposes ONE tool, `get_time`.
 *
 * Risk LEVEL 0: reads the system clock only. No filesystem, network, env, or
 * process access. Kept in-repo so tests are hermetic and no credentials exist.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const TIME_SERVER_ID = "vanta-time";
export const GET_TIME_TOOL = "get_time";

export function describeTime(timezone: string | undefined, now: Date = new Date()) {
  const tz = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Throws RangeError for invalid IANA zones.
  const local = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    dateStyle: "full",
    timeStyle: "long",
  }).format(now);
  return { iso: now.toISOString(), timezone: tz, local };
}

export function createTimeServer(): McpServer {
  const server = new McpServer({ name: TIME_SERVER_ID, version: "0.1.0" });

  server.registerTool(
    GET_TIME_TOOL,
    {
      title: "Get current time",
      description:
        "Returns the current date and time. Read-only. Optionally pass an IANA timezone such as 'America/Chicago'.",
      inputSchema: {
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA timezone name, e.g. 'America/Chicago'. Defaults to the host timezone."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      try {
        const info = describeTime(timezone);
        return { content: [{ type: "text", text: JSON.stringify(info) }] };
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid timezone: ${String(timezone)}` }],
        };
      }
    },
  );

  return server;
}

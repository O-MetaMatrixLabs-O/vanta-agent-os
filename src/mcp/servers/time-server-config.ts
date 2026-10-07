/**
 * Connection config for the in-repo time server over stdio.
 * Works from source (spawns via `node --import tsx`) and from `dist/` (plain node).
 */

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "../client.js";
import { GET_TIME_TOOL, TIME_SERVER_ID } from "./time-server.js";

export function timeServerStdioConfig(): McpServerConfig {
  const here = fileURLToPath(import.meta.url);
  const dir = dirname(here);
  const fromSource = here.endsWith(".ts");
  const entry = join(dir, fromSource ? "time-server-stdio.ts" : "time-server-stdio.js");
  const repoRoot = resolve(dir, "..", "..", "..");
  return {
    id: TIME_SERVER_ID,
    transport: {
      kind: "stdio",
      command: process.execPath,
      args: fromSource ? ["--import", "tsx", entry] : [entry],
      cwd: repoRoot,
    },
    // Local classification — the server's readOnlyHint is NOT trusted for this.
    toolRisk: { [GET_TIME_TOOL]: 0 },
    // Explicit (never inferred from risk): reading the clock has no side effects.
    toolIdempotent: { [GET_TIME_TOOL]: true },
  };
}

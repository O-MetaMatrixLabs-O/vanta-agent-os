/**
 * Configuration loaded from environment (see .env.example).
 * No secrets committed; placeholders only.
 */

import type { AutonomyLevel } from "../core/types.js";

export interface VantaConfig {
  modelEndpoint: string;
  modelName: string;
  logLevel: "debug" | "info" | "warn" | "error";
  autonomyLevel: AutonomyLevel;
  dataDir: string;
  dryRun: boolean;
  mcpConfigPath?: string;
}

function parseAutonomy(raw: string | undefined): AutonomyLevel {
  const n = Number(raw ?? "0");
  if (n === 0 || n === 1 || n === 2 || n === 3 || n === 4) {
    return n;
  }
  return 0;
}

function parseLogLevel(
  raw: string | undefined,
): VantaConfig["logLevel"] {
  const v = (raw ?? "info").toLowerCase();
  if (v === "debug" || v === "info" || v === "warn" || v === "error") {
    return v;
  }
  return "info";
}

/**
 * Load config from process.env using VANTA_* keys.
 * Defaults favor local Ollama + autonomy 0 + dry-run.
 */
export function loadConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): VantaConfig {
  return {
    modelEndpoint: env.VANTA_MODEL_ENDPOINT ?? "http://127.0.0.1:11434",
    modelName: env.VANTA_MODEL_NAME ?? "llama3.2",
    logLevel: parseLogLevel(env.VANTA_LOG_LEVEL),
    autonomyLevel: parseAutonomy(env.VANTA_AUTONOMY_LEVEL),
    dataDir: env.VANTA_DATA_DIR ?? "./data",
    dryRun: (env.VANTA_DRY_RUN ?? "true").toLowerCase() !== "false",
    mcpConfigPath: env.VANTA_MCP_CONFIG,
  };
}

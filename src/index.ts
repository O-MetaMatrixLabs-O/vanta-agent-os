/**
 * Vanta Agent OS — Phase 0 entry placeholder.
 *
 * Phase 0 delivers interfaces, types, and documentation only.
 * Phase 1 wires a local model (e.g. Ollama) and a first MCP tool.
 *
 * @packageDocumentation
 */

export type { AgentCore, AgentCoreOptions, AgentRunResult } from "./core/agent.js";
export type { IdentityConfig } from "./core/identity.js";
export {
  TaskStatus,
  type Task,
  type TaskBudget,
  type TaskId,
} from "./core/task.js";
export type {
  JsonValue,
  RiskLevel,
  AutonomyLevel,
} from "./core/types.js";

export type {
  ModelProvider,
  ModelCapabilities,
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelError,
} from "./model/types.js";
export type { ModelRouter } from "./model/router.js";

export type { ToolRegistry, ToolDefinition } from "./tools/registry.js";
export type {
  PermissionEngine,
  PermissionDecision,
  PermissionRequest,
} from "./tools/permissions.js";
export type { ToolOrchestrator, ToolInvocationResult } from "./tools/orchestrator.js";

export type { McpGateway, McpServerRef } from "./mcp/client.js";

export type {
  MemoryLayer,
  MemoryKind,
  MemoryRecord,
} from "./memory/types.js";

export type { StructuredLog, LogLevel } from "./observability/logger.js";
export { redactSecrets } from "./observability/logger.js";

export type { VantaConfig } from "./config/schema.js";
export { loadConfigFromEnv } from "./config/schema.js";

/**
 * Placeholder entry — returns scaffold metadata.
 * No model calls, MCP connections, or autonomous loops in Phase 0.
 */
export function getPhaseInfo(): { phase: number; name: string; status: string } {
  return {
    phase: 0,
    name: "Architecture",
    status: "interfaces-and-docs",
  };
}

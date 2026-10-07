/**
 * Vanta Agent OS — public library surface.
 *
 * Phase 1: local model response + one bounded MCP tool round.
 * Concrete providers (e.g. OllamaProvider) are exported for composition
 * roots, but nothing under core/ or tools/ depends on them.
 *
 * @packageDocumentation
 */

export type { AgentCore, AgentCoreOptions, AgentRunResult } from "./core/agent.js";
export type { IdentityConfig } from "./core/identity.js";
export { TaskStatus, type Task, type TaskBudget, type TaskId } from "./core/task.js";
export type { JsonValue, JsonObject, RiskLevel, AutonomyLevel } from "./core/types.js";
export { isRiskLevel } from "./core/types.js";

export {
  VantaRuntime,
  DEFAULT_SYSTEM_PROMPT,
  type VantaRuntimeOptions,
  type TurnOptions,
  type TurnResult,
} from "./core/runtime.js";

export {
  ModelError,
  type ModelProvider,
  type ModelCapabilities,
  type ModelGenerateRequest,
  type ModelGenerateResult,
  type ModelMessage,
  type ModelToolCall,
  type ModelToolSpec,
  type ModelErrorCode,
} from "./model/types.js";
export type { ModelRouter } from "./model/router.js";
export { OllamaProvider, type OllamaProviderOptions } from "./model/providers/ollama.js";

export { InMemoryToolRegistry, type ToolRegistry, type ToolDefinition } from "./tools/registry.js";
export {
  PolicyPermissionEngine,
  type PermissionEngine,
  type PermissionDecision,
  type PermissionRequest,
  type PermissionPolicy,
} from "./tools/permissions.js";
export {
  DefaultToolOrchestrator,
  type ToolOrchestrator,
  type ToolInvocationRequest,
  type ToolInvocationResult,
  type ToolExecutor,
  type ToolResultStatus,
} from "./tools/orchestrator.js";
export { AjvArgumentValidator, type ArgumentValidator } from "./tools/validation.js";

export {
  SdkMcpGateway,
  type McpGateway,
  type McpServerConfig,
  type McpServerRef,
} from "./mcp/client.js";
export { createTimeServer, GET_TIME_TOOL, TIME_SERVER_ID } from "./mcp/servers/time-server.js";
export { timeServerStdioConfig } from "./mcp/servers/time-server-config.js";

export type { MemoryLayer, MemoryKind, MemoryRecord } from "./memory/types.js";

export {
  createLogger,
  createMemorySink,
  redactSecrets,
  redactValue,
  type Logger,
  type StructuredLog,
  type LogLevel,
} from "./observability/logger.js";

export {
  loadConfigFromEnv,
  loadTaskLimits,
  MAX_TOOL_CALLS_HARD_CAP,
  TASK_LIMIT_SPECS,
  type TaskLimits,
  type VantaConfig,
} from "./config/schema.js";

export { TaskEngine, TaskEngineError, type TaskEngineOptions, type ModelStepRunner } from "./tasks/engine.js";
export { FileTaskStore, TaskLockedError, TaskStoreError } from "./tasks/store.js";
export { FakeClock, systemClock, type Clock } from "./tasks/clock.js";
export {
  parseTaskDefinition,
  TaskDefinitionError,
  TRANSITIONS,
  canTransition,
  type TaskDefinition,
  type TaskRecord,
  type StepSpec,
} from "./tasks/types.js";

export function getPhaseInfo(): { phase: number; name: string; status: string } {
  return { phase: 2, name: "Task Engine", status: "bounded-sequential" };
}

// Stage 0 (P4): the supported production construction path for security state.
// The direct constructors above remain exported for compatibility and tests.
export {
  createSecuritySetup,
  createSecurityCore,
  type SecuritySetup,
  type SecuritySetupInput,
  type SecurityCore,
  type SecurityCoreInput,
  type ToolMetadata,
  type ToolMetadataLookup,
} from "./security/setup.js";
export {
  createPolicySnapshot,
  POLICY_VERSION,
  type PolicySnapshot,
  type PolicySnapshotInput,
} from "./security/policy-snapshot.js";
export { RegistrySealedError, type ReadonlyToolRegistry } from "./tools/registry.js";

/**
 * Shared security setup (Stage 0 / P4, IDEA-019).
 *
 * The ONE construction path for the security-relevant runtime state: the
 * policy snapshot, the Permission Engine, the tool registry (risk and
 * idempotency classification), and the orchestrator that enforces them.
 * Every entry point (chat turn, task CLI, any future CLI) builds through here,
 * so there is no second, divergent wiring.
 *
 * This module CONSTRUCTS; it never DECIDES. It never evaluates a permission
 * request and never constructs a permission decision. The Permission Engine
 * remains the sole authorization authority. It offers no API to raise
 * autonomy, edit allow/deny lists, or reclassify tools after setup.
 *
 * Out of scope here: model providers, task engine/store, CLI parsing, MCP
 * gateway/config architecture, approvals.
 */

import type { RiskLevel } from "../core/types.js";
import type { McpServerConfig, SdkMcpGateway } from "../mcp/client.js";
import type { Logger } from "../observability/logger.js";
import { DefaultToolOrchestrator, type ToolExecutor } from "../tools/orchestrator.js";
import { PolicyPermissionEngine, type PermissionEngine } from "../tools/permissions.js";
import { InMemoryToolRegistry, type ReadonlyToolRegistry, type ToolDefinition, type ToolRegistry } from "../tools/registry.js";
import type { PolicySnapshot } from "./policy-snapshot.js";

export interface SecurityCoreInput {
  /** Frozen policy (see createPolicySnapshot). The engine is built from this only. */
  policy: PolicySnapshot;
  logger: Logger;
  toolTimeoutMs: number;
  /** Existing MCP gateway used as the MCP executor (no gateway/config architecture here). */
  mcpGateway?: SdkMcpGateway;
  /** Native tool executor, if any. */
  nativeExecutor?: ToolExecutor;
}

export interface SecuritySetupInput extends SecurityCoreInput {
  /** Existing MCP server configs to connect and register (classification comes from them). */
  mcpServers?: readonly McpServerConfig[];
  /** Native tool definitions to register. */
  nativeTools?: readonly ToolDefinition[];
}

/** Read-only, per-tool metadata used by the Task Engine (and later by ADR-017 projections). */
export interface ToolMetadata {
  readonly riskLevel: RiskLevel;
  readonly riskClassified: boolean;
  /** Descriptive metadata only. Never an authorization input (ADR-014 A4, D6). */
  readonly idempotent: boolean;
}

export interface ToolMetadataLookup {
  get(name: string): ToolMetadata | undefined;
}

export interface SecuritySetup {
  readonly policy: PolicySnapshot;
  readonly permissions: PermissionEngine;
  readonly orchestrator: DefaultToolOrchestrator;
  /**
   * The registry, SEALED: `register` throws. Typed as ToolRegistry only because
   * existing consumers (VantaRuntime, gateway) take that type.
   */
  readonly registry: ToolRegistry & ReadonlyToolRegistry;
  readonly toolMetadata: ToolMetadataLookup;
}

/**
 * Low-level construction shared by createSecuritySetup and test harnesses that
 * register tools incrementally. The registry is NOT sealed. Production code
 * must use createSecuritySetup (enforced by tests/architecture.test.ts).
 */
export interface SecurityCore {
  readonly policy: PolicySnapshot;
  readonly permissions: PermissionEngine;
  readonly orchestrator: DefaultToolOrchestrator;
  readonly registry: InMemoryToolRegistry;
}

export function createSecurityCore(input: SecurityCoreInput): SecurityCore {
  const { policy } = input;
  const registry = new InMemoryToolRegistry();
  const permissions = new PolicyPermissionEngine({
    autonomyLevel: policy.autonomyLevel,
    allowlist: policy.allowlist ?? undefined,
    denylist: policy.denylist,
    approvalMaxRisk: policy.approvalMaxRisk,
  });
  const orchestrator = new DefaultToolOrchestrator({
    registry,
    permissions,
    executors: { mcp: input.mcpGateway, native: input.nativeExecutor },
    logger: input.logger,
    timeoutMs: input.toolTimeoutMs,
    dryRun: policy.dryRun,
  });
  return Object.freeze({ policy, permissions, orchestrator, registry });
}

/** The production construction path. Registers the given tools, then seals the registry. */
export async function createSecuritySetup(input: SecuritySetupInput): Promise<SecuritySetup> {
  const core = createSecurityCore(input);
  for (const tool of input.nativeTools ?? []) core.registry.register(tool);
  for (const server of input.mcpServers ?? []) {
    if (!input.mcpGateway) throw new Error("createSecuritySetup: mcpServers given without an mcpGateway");
    await input.mcpGateway.connect(server);
    await input.mcpGateway.registerTools(server.id, core.registry);
  }
  core.registry.seal();
  const registry = core.registry;
  const toolMetadata: ToolMetadataLookup = Object.freeze({
    get(name: string): ToolMetadata | undefined {
      const t = registry.get(name);
      if (!t) return undefined;
      return Object.freeze({
        riskLevel: t.riskLevel,
        // Same default as the orchestrator (orchestrator.ts:310); unchanged in Stage 0.
        riskClassified: t.riskClassified ?? t.source === "native",
        idempotent: t.idempotent === true,
      });
    },
  });
  return Object.freeze({
    policy: core.policy,
    permissions: core.permissions,
    orchestrator: core.orchestrator,
    registry,
    toolMetadata,
  });
}

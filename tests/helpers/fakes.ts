import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RiskLevel } from "../../src/core/types.js";
import { SdkMcpGateway } from "../../src/mcp/client.js";
import type {
  ModelCapabilities,
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelProvider,
} from "../../src/model/types.js";
import { createLogger, createMemorySink, type Logger, type StructuredLog } from "../../src/observability/logger.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecurityCore } from "../../src/security/setup.js";
import type { DefaultToolOrchestrator, ToolExecutor } from "../../src/tools/orchestrator.js";
import type { PermissionPolicy } from "../../src/tools/permissions.js";
import type { InMemoryToolRegistry } from "../../src/tools/registry.js";

/** Provider-agnostic fake: returns scripted results and records requests. */
export class ScriptedModelProvider implements ModelProvider {
  readonly id = "fake:scripted";
  readonly requests: ModelGenerateRequest[] = [];
  constructor(private readonly script: Array<ModelGenerateResult | ((req: ModelGenerateRequest) => ModelGenerateResult)>) {}
  capabilities(): ModelCapabilities {
    return { streaming: false, toolCalling: true, structuredOutput: false };
  }
  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    // Deep copy so later mutation of the runtime's message array doesn't affect assertions.
    this.requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })));
    const step = this.script[this.requests.length - 1];
    if (!step) throw new Error(`ScriptedModelProvider: no scripted response #${this.requests.length}`);
    return typeof step === "function" ? step(request) : step;
  }
}

/** Connect an in-process McpServer to the gateway via the SDK InMemoryTransport. */
export async function connectInMemory(
  gateway: SdkMcpGateway,
  id: string,
  server: McpServer,
  toolRisk: Record<string, RiskLevel>,
): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await gateway.connect({ id, transport: { kind: "custom", create: () => clientTransport }, toolRisk });
}

export interface Harness {
  registry: InMemoryToolRegistry;
  gateway: SdkMcpGateway;
  orchestrator: DefaultToolOrchestrator;
  logger: Logger;
  logs: StructuredLog[];
}

export function createHarness(opts: {
  policy?: Partial<PermissionPolicy>;
  timeoutMs?: number;
  dryRun?: boolean;
  native?: ToolExecutor;
} = {}): Harness {
  const { sink, entries } = createMemorySink();
  const logger = createLogger({ level: "debug", sink });
  const gateway = new SdkMcpGateway(logger);
  // Built through the shared security setup (Stage 0), so tested wiring == production wiring.
  // Default mirrors production: autonomy 0 (manual confirmation for every call).
  // createSecurityCore leaves the registry unsealed because tests register tools incrementally.
  const { registry, orchestrator } = createSecurityCore({
    policy: createPolicySnapshot({
      autonomyLevel: opts.policy?.autonomyLevel ?? 0,
      toolAllowlist: opts.policy?.allowlist,
      toolDenylist: opts.policy?.denylist,
      dryRun: opts.dryRun ?? false,
    }),
    logger,
    toolTimeoutMs: opts.timeoutMs ?? 2_000,
    mcpGateway: gateway,
    nativeExecutor: opts.native,
  });
  return { registry, gateway, orchestrator, logger, logs: entries };
}

#!/usr/bin/env node
/**
 * Thin CLI / composition root for Phase 1.
 *
 *   npm run vanta -- "What time is it in Tokyo?"          # autonomy 0: get_time → APPROVAL_REQUIRED
 *   VANTA_AUTONOMY_LEVEL=1 npm run vanta -- "What time is it in Tokyo?"   # explicit elevation: get_time runs
 *   npm run vanta -- --no-tools "Say hello"
 *   npm run vanta -- task run examples/tasks/time-pair.json   # Phase 2 Task Engine (see cli-task.ts)
 *
 * This is the ONLY place that picks concrete implementations (Ollama, the
 * in-repo MCP server). Security state (policy, Permission Engine, registry,
 * orchestrator) is built ONLY via createSecuritySetup (Stage 0 / P4). Answer goes to stdout; structured logs go to stderr.
 */

import { randomUUID } from "node:crypto";
import { taskMain } from "./cli-task.js";
import { clampApprovalTtlMs, loadConfigFromEnv } from "./config/schema.js";
import { VantaRuntime } from "./core/runtime.js";
import { loadMcpConfig } from "./mcp/config.js";
import { buildMcpServerConfigs, ConfiguredMcpGateway } from "./mcp/configured-servers.js";
import { OllamaProvider } from "./model/providers/ollama.js";
import { ModelError } from "./model/types.js";
import { createLogger } from "./observability/logger.js";
import type { McpServerConfig } from "./mcp/client.js";
import type { JsonValue } from "./core/types.js";
import { buildAuthorizationRequest, toApprovalContext } from "./security/approval-context.js";
import { buildAuthorizationAudit } from "./security/audit.js";
import { parseStrictJson } from "./security/canonicalization.js";
import { newRequestNonce, type BindingHash } from "./security/approval-types.js";
import { createPolicySnapshot } from "./security/policy-snapshot.js";
import { createSecuritySetup } from "./security/setup.js";
import { TaskEngine, type ApprovalBuildInput, type ApprovalBuildResult, type ApprovalRequestBuilder } from "./tasks/engine.js";
import { AjvArgumentValidator } from "./tools/validation.js";
import { FileTaskStore } from "./tasks/store.js";

/**
 * MCP Stage M2 (ADR-019): load VANTA_MCP_CONFIG (unset = built-in vanta-time) and
 * build the configured gateway + server list for createSecuritySetup. Called ONLY
 * on paths that connect MCP tools, so offline commands never read the config (S3-D6).
 */
function configuredMcp(logger: ReturnType<typeof createLogger>): { gateway: ConfiguredMcpGateway; servers: McpServerConfig[] } {
  const mcpConfig = loadMcpConfig(process.env);
  const { servers, policies } = buildMcpServerConfigs(mcpConfig, process.env, logger);
  return { gateway: new ConfiguredMcpGateway(logger, policies), servers };
}

interface CliArgs {
  prompt: string;
  toolsEnabled: boolean;
  model?: string;
  endpoint?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const rest: string[] = [];
  const out: CliArgs = { prompt: "", toolsEnabled: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--no-tools") out.toolsEnabled = false;
    else if (a === "--model") out.model = argv[++i];
    else if (a === "--endpoint") out.endpoint = argv[++i];
    else if (a === "-h" || a === "--help") {
      process.stdout.write(
        'Usage: npm run vanta -- [--no-tools] [--model NAME] [--endpoint URL] "prompt"\n',
      );
      process.exit(0);
    } else rest.push(a);
  }
  out.prompt = rest.join(" ").trim();
  return out;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === "task") return runTaskCli(argv.slice(1));
  const args = parseArgs(argv);
  if (!args.prompt) {
    process.stderr.write('error: missing prompt. Usage: npm run vanta -- "your prompt"\n');
    return 64;
  }

  const config = loadConfigFromEnv();
  const logger = createLogger({ level: config.logLevel });

  const model = new OllamaProvider({
    baseUrl: args.endpoint ?? config.modelEndpoint,
    model: args.model ?? config.modelName,
    timeoutMs: config.modelTimeoutMs,
  });

  const policy = createPolicySnapshot(config);
  let gateway: ConfiguredMcpGateway | undefined;

  try {
    const mcp = args.toolsEnabled ? configuredMcp(logger) : undefined;
    gateway = mcp?.gateway ?? new ConfiguredMcpGateway(logger, new Map());
    const security = await createSecuritySetup({
      policy,
      logger,
      toolTimeoutMs: config.toolTimeoutMs,
      mcpGateway: gateway,
      mcpServers: mcp ? mcp.servers : [],
    });

    const runtime = new VantaRuntime({
      model,
      registry: security.registry,
      orchestrator: security.orchestrator,
      logger,
      maxToolCallsPerTurn: config.maxToolCallsPerTurn,
    });
    const result = await runtime.runTurn(args.prompt, { toolsEnabled: args.toolsEnabled });

    process.stdout.write(`${result.response.trim()}\n`);
    if (result.toolCalls.length > 0) {
      const summary = result.toolCalls.map((t) => `${t.toolName}=${t.status}`).join(", ");
      process.stderr.write(`[vanta] tools: ${summary}\n`);
    }
    const needsApproval = result.toolCalls.filter((t) => t.status === "approval_required");
    if (needsApproval.length > 0) {
      process.stderr.write(
        `[vanta] APPROVAL REQUIRED: ${needsApproval.map((t) => t.toolName).join(", ")} was NOT executed. ` +
          `Autonomy level ${security.policy.autonomyLevel} requires manual confirmation for every tool call, and there is ` +
          `no approval mechanism yet (scoped approvals are the planned next capability). Changing the autonomy level ` +
          `(e.g. VANTA_AUTONOMY_LEVEL=1, which permits risk-0 tools) is a deliberate configuration change for the ` +
          `whole process, NOT an approval of this call.\n`,
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof ModelError) {
      process.stderr.write(`[vanta] model error (${err.code}): ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`[vanta] error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    await gateway?.close();
  }
}

async function runTaskCli(argv: string[]): Promise<number> {
  const config = loadConfigFromEnv();
  const logger = createLogger({ level: config.logLevel });
  const policy = createPolicySnapshot(config);
  let gateway: ConfiguredMcpGateway | undefined;
  const model = new OllamaProvider({ baseUrl: config.modelEndpoint, model: config.modelName, timeoutMs: config.modelTimeoutMs });
  const build = async () => {
    // Stage 3 S3-D6: skip MCP connection for read/grant/reject/revoke/status/pause.
    const connectTools = argv[0] === "run" || argv[0] === "resume" || argv[0] === "request-approval" || argv[0] === "goal";
    const mcp = connectTools ? configuredMcp(logger) : undefined;
    gateway = mcp?.gateway ?? new ConfiguredMcpGateway(logger, new Map());
    const security = await createSecuritySetup({
      policy,
      logger,
      toolTimeoutMs: config.toolTimeoutMs,
      mcpGateway: gateway,
      mcpServers: mcp ? mcp.servers : [],
    });
    const runtime = new VantaRuntime({
      model,
      registry: security.registry,
      orchestrator: security.orchestrator,
      logger,
      maxToolCallsPerTurn: config.maxToolCallsPerTurn,
    });
    const validator = new AjvArgumentValidator();
    const approvalBuilder: ApprovalRequestBuilder = {
      build(input: ApprovalBuildInput): ApprovalBuildResult {
        const tool = security.registry.get(input.toolName);
        if (!tool) return { ok: false, reason: `tool "${input.toolName}" is not registered` };
        if (security.policy.denylist.includes(tool.name)) return { ok: false, reason: `tool "${tool.name}" is on the denylist` };
        if (security.policy.allowlist !== null && !security.policy.allowlist.includes(tool.name)) {
          return { ok: false, reason: `tool "${tool.name}" is not on the allowlist` };
        }
        const classified = tool.riskClassified ?? tool.source === "native";
        if (!classified) return { ok: false, reason: `tool "${tool.name}" is unclassified and cannot be approved` };
        if (tool.riskLevel === 4) return { ok: false, reason: `tool "${tool.name}" is risk 4 (never approvable)` };
        if (tool.riskLevel > security.policy.approvalMaxRisk) {
          return { ok: false, reason: `tool "${tool.name}" risk ${tool.riskLevel} exceeds approval ceiling ${security.policy.approvalMaxRisk}` };
        }
        if (security.policy.dryRun && tool.riskLevel > 0) {
          return { ok: false, reason: `dry-run is active for tool "${tool.name}" (risk ${tool.riskLevel}); approvals are refused during dry-run` };
        }
        const authReq = buildAuthorizationRequest({
          taskId: input.taskId,
          stepId: input.stepId,
          attempt: input.attempt,
          policy: security.policy,
          tool,
          resolvedArgs: input.resolvedArgs,
          rawArgs: input.rawArgs,
          stepKinds: input.stepKinds,
          simulated: input.simulated,
          requestNonce: newRequestNonce(),
          now: input.now,
        });
        if (authReq.evidence.provenanceLabels.some((l) => l.startsWith("simulated:"))) {
          return { ok: false, reason: `step "${input.stepId}" consumes simulated (dry-run) output and is not approvable` };
        }
        if (!authReq.envelope || !authReq.evidence.recomputedBindingHash) {
          return { ok: false, reason: authReq.unrepresentableReason ?? "arguments or schema are not canonically representable" };
        }
        const validation = validator.validate(tool, authReq.args);
        const ttlMs = input.ttlMs !== undefined ? clampApprovalTtlMs(input.ttlMs) : config.approvalTtlMs;
        return {
          ok: true,
          approvalId: `apr-${input.now.toString(36)}-${randomUUID().slice(0, 8)}`,
          envelope: authReq.envelope,
          bindingHash: authReq.evidence.recomputedBindingHash as BindingHash,
          expiresAt: input.now + ttlMs,
          schemaCheck: validation.ok ? { ok: true } : { ok: false, errors: validation.errors },
        };
      },
      prepareExecution(input) {
        if (!input.candidate) return { frozenArgs: null, recomputedBindingHash: null };
        const tool = security.registry.get(input.toolName);
        if (!tool) return { frozenArgs: null, recomputedBindingHash: null };
        const authReq = buildAuthorizationRequest({
          taskId: input.taskId,
          stepId: input.stepId,
          attempt: input.attempt,
          policy: security.policy,
          tool,
          resolvedArgs: input.resolvedArgs,
          rawArgs: input.rawArgs,
          stepKinds: input.stepKinds,
          simulated: input.simulated,
          requestNonce: input.candidate.envelope.requestNonce,
          now: input.now,
        });
        const c = input.candidate;
        return {
          approval: toApprovalContext(authReq, {
            approvalId: c.approvalId,
            state: c.state,
            taskId: c.envelope.task.taskId,
            stepId: c.envelope.step.stepId,
            attempt: c.envelope.step.attempt,
            bindingHash: c.bindingHash,
            requestedAt: c.requestedAt,
            expiresAt: c.expiresAt,
          }),
          frozenArgs: authReq.args as Record<string, JsonValue> | null,
          recomputedBindingHash: authReq.evidence.recomputedBindingHash,
        };
      },
      buildAudit(input) {
        return buildAuthorizationAudit({
          policy: security.policy,
          toolName: input.toolName,
          tool: security.registry.get(input.toolName),
          resolvedArgs: input.resolvedArgs,
          rawArgs: input.rawArgs,
          stepKinds: input.stepKinds,
          simulated: input.simulated,
          decision: input.decision.kind,
          rule: input.decision.rule,
          reason: input.decision.reason,
          approvalId: input.approvalId,
          bindingHash: input.bindingHash,
        });
      },
    };
    const store = new FileTaskStore(config.dataDir);
    // Release only locks this process owns, on any exit path.
    process.once("exit", () => store.releaseAll());
    return new TaskEngine({
      store,
      tools: security.orchestrator,
      toolMetadata: security.toolMetadata,
      model: runtime,
      limits: config.taskLimits,
      loopLimits: config.loopLimits,
      logger,
      approvalBuilder,
      parseStrictJson,
      loopModel: {
        generate: (req) =>
          model.generate({
            messages: [...req.messages],
            structured: req.structured,
            temperature: req.temperature,
            signal: req.signal,
          }),
      },
      toolCatalog: () =>
        security.registry
          .list()
          .filter(
            (t) =>
              !security.policy.denylist.includes(t.name) &&
              (security.policy.allowlist === null || security.policy.allowlist.includes(t.name)),
          )
          .map((t) => ({
            name: t.name,
            description: t.description,
            riskLevel: t.riskLevel,
            parameters: t.parameters,
          })),
    });
  };
  try {
    return await taskMain(argv, build, policy, config.loopLimits);
  } catch (err) {
    process.stderr.write(`[vanta] error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    await gateway?.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`[vanta] fatal: ${String(err)}\n`);
    process.exit(1);
  },
);

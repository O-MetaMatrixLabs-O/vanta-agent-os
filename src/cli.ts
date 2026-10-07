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

import { taskMain } from "./cli-task.js";
import { loadConfigFromEnv } from "./config/schema.js";
import { VantaRuntime } from "./core/runtime.js";
import { SdkMcpGateway } from "./mcp/client.js";
import { timeServerStdioConfig } from "./mcp/servers/time-server-config.js";
import { OllamaProvider } from "./model/providers/ollama.js";
import { ModelError } from "./model/types.js";
import { createLogger } from "./observability/logger.js";
import { createPolicySnapshot } from "./security/policy-snapshot.js";
import { createSecuritySetup } from "./security/setup.js";
import { TaskEngine } from "./tasks/engine.js";
import { FileTaskStore } from "./tasks/store.js";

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
  const gateway = new SdkMcpGateway(logger);

  try {
    const security = await createSecuritySetup({
      policy,
      logger,
      toolTimeoutMs: config.toolTimeoutMs,
      mcpGateway: gateway,
      mcpServers: args.toolsEnabled ? [timeServerStdioConfig()] : [],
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
    await gateway.close();
  }
}

async function runTaskCli(argv: string[]): Promise<number> {
  const config = loadConfigFromEnv();
  const logger = createLogger({ level: config.logLevel });
  const policy = createPolicySnapshot(config);
  const gateway = new SdkMcpGateway(logger);
  const model = new OllamaProvider({ baseUrl: config.modelEndpoint, model: config.modelName, timeoutMs: config.modelTimeoutMs });
  const build = async () => {
    // MCP connection timing unchanged: only for subcommands that may execute tools.
    const connectTools = argv[0] !== "status" && argv[0] !== "pause";
    const security = await createSecuritySetup({
      policy,
      logger,
      toolTimeoutMs: config.toolTimeoutMs,
      mcpGateway: gateway,
      mcpServers: connectTools ? [timeServerStdioConfig()] : [],
    });
    const runtime = new VantaRuntime({
      model,
      registry: security.registry,
      orchestrator: security.orchestrator,
      logger,
      maxToolCallsPerTurn: config.maxToolCallsPerTurn,
    });
    const store = new FileTaskStore(config.dataDir);
    // Release only locks this process owns, on any exit path.
    process.once("exit", () => store.releaseAll());
    return new TaskEngine({
      store,
      tools: security.orchestrator,
      toolMetadata: security.toolMetadata,
      model: runtime,
      limits: config.taskLimits,
      logger,
    });
  };
  try {
    return await taskMain(argv, build, policy);
  } catch (err) {
    process.stderr.write(`[vanta] error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    await gateway.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`[vanta] fatal: ${String(err)}\n`);
    process.exit(1);
  },
);

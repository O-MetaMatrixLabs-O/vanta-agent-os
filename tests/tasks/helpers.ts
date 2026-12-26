import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_LIMIT_SPECS, type TaskLimits } from "../../src/config/schema.js";
import type { AutonomyLevel, JsonValue, RiskLevel } from "../../src/core/types.js";
import { VantaRuntime } from "../../src/core/runtime.js";
import type { ModelGenerateRequest, ModelGenerateResult, ModelProvider } from "../../src/model/types.js";
import { silentLogger } from "../../src/observability/logger.js";
import { createPolicySnapshot } from "../../src/security/policy-snapshot.js";
import { createSecurityCore } from "../../src/security/setup.js";
import type { ToolExecutionOutput } from "../../src/tools/orchestrator.js";
import { FakeClock } from "../../src/tasks/clock.js";
import { TaskEngine } from "../../src/tasks/engine.js";
import { FileTaskStore } from "../../src/tasks/store.js";
import type { Liveness, LockEnvironment } from "../../src/tasks/lock.js";
import { ScriptedModelProvider } from "../helpers/fakes.js";

export const DEFAULT_LIMITS: TaskLimits = Object.fromEntries(
  Object.entries(TASK_LIMIT_SPECS).map(([k, v]) => [k, v.def]),
) as unknown as TaskLimits;

export type Handler = (args: Record<string, JsonValue>, ctx: { signal: AbortSignal }) => Promise<ToolExecutionOutput> | ToolExecutionOutput;

export interface ToolCallRecord {
  name: string;
  args: Record<string, JsonValue>;
  signal: AbortSignal;
}

/** Native test tools. Idempotency is declared explicitly per tool, never derived from risk. */
const TOOLS: { name: string; risk: RiskLevel; idempotent?: boolean }[] = [
  { name: "read_a", risk: 0, idempotent: true },
  { name: "read_b", risk: 0 }, // risk 0 but NOT declared idempotent
  { name: "write_x", risk: 1 },
  { name: "write_y", risk: 3 },
];

export function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), "vanta-tasks-"));
}

export function makeEnv(opts: {
  dir?: string;
  autonomy?: AutonomyLevel;
  limits?: Partial<TaskLimits>;
  handlers?: Record<string, Handler>;
  model?: ModelProvider;
  modelScript?: Array<ModelGenerateResult | ((req: ModelGenerateRequest) => ModelGenerateResult)>;
  clock?: FakeClock;
  calls?: ToolCallRecord[];
  toolTimeoutMs?: number;
  lockEnv?: LockEnvironment;
  dryRun?: boolean;
  /** Optional hook run BEFORE onDispatch (simulates known pre-dispatch failure, e.g. disconnected). */
  preDispatchFail?: Record<string, () => Error | undefined>;
}) {
  const dir = opts.dir ?? tmpDataDir();
  const clock = opts.clock ?? new FakeClock();
  const calls = opts.calls ?? [];
  const handlers = opts.handlers ?? {};
  // Built through the shared security setup (Stage 0), so tested wiring == production wiring.
  const { registry, orchestrator } = createSecurityCore({
    policy: createPolicySnapshot({ autonomyLevel: opts.autonomy ?? 0, dryRun: opts.dryRun ?? false }),
    logger: silentLogger,
    toolTimeoutMs: opts.toolTimeoutMs ?? 60_000,
    nativeExecutor: {
      reportsDispatch: Boolean(opts.preDispatchFail),
      async execute(tool, args, { signal, onDispatch }) {
        const preErr = opts.preDispatchFail?.[tool.name]?.();
        if (preErr) {
          calls.push({ name: tool.name, args, signal });
          throw preErr;
        }
        if (opts.preDispatchFail) onDispatch?.();
        calls.push({ name: tool.name, args, signal });
        const h = handlers[tool.name];
        return h ? h(args, { signal }) : { isError: false, content: `${tool.name}:${JSON.stringify(args)}` };
      },
    },
  });
  for (const t of TOOLS) {
    registry.register({
      name: t.name,
      description: t.name,
      parameters: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
      riskLevel: t.risk,
      source: "native",
      idempotent: t.idempotent,
    });
  }
  const model = opts.model ?? new ScriptedModelProvider(opts.modelScript ?? []);
  const runtime = new VantaRuntime({ model, registry, orchestrator, logger: silentLogger });
  const store = new FileTaskStore(dir, opts.lockEnv);
  const engine = new TaskEngine({
    store,
    tools: orchestrator,
    toolMetadata: registry,
    model: runtime,
    limits: { ...DEFAULT_LIMITS, ...opts.limits },
    clock,
    logger: silentLogger,
  });
  return { dir, clock, calls, registry, orchestrator, engine, store, model };
}

/** Promise that never settles until the signal aborts; resolves to an aborted-style result. */
export function hangUntilAbort(onStart?: () => void): Handler {
  return (_args, { signal }) =>
    new Promise((resolve) => {
      onStart?.();
      signal.addEventListener("abort", () => resolve({ isError: true, content: "aborted" }), { once: true });
    });
}

export const flush = () => new Promise((r) => setImmediate(r));

/** Deterministic lock environment: pid/host/liveness/start-time are all injected. */
export function fakeLockEnv(o: {
  pid?: number;
  host?: string;
  live?: Record<number, Liveness>;
  start?: Record<number, string | null>;
  now?: number;
}): LockEnvironment & { live: Record<number, Liveness>; start: Record<number, string | null> } {
  const pid = o.pid ?? 100;
  const live = { [pid]: "alive" as Liveness, ...(o.live ?? {}) };
  const start = { [pid]: "1000", ...(o.start ?? {}) };
  return {
    pid,
    hostname: () => o.host ?? "host-a",
    liveness: (p) => live[p] ?? "dead",
    startTime: (p) => (p in start ? (start[p] as string | null) : null),
    now: () => o.now ?? 1_800_000_000_000,
    live,
    start,
  };
}

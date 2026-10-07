/**
 * `vanta task …` subcommands (Phase 2, ADR-014).
 *
 *   npm run vanta -- task run examples/tasks/time-pair.json
 *   npm run vanta -- task status [id]
 *   npm run vanta -- task resume <id>
 *
 * Ctrl-C cancels a running task cooperatively. Exit codes: COMPLETED 0,
 * FAILED 1, AWAITING_APPROVAL 3, BLOCKED 4, PAUSED 5, CANCELLED 130, usage 64.
 */

import { readFileSync } from "node:fs";
import type { TaskEngine } from "./tasks/engine.js";
import { TaskStatus, type TaskRecord } from "./tasks/types.js";

export const TASK_EXIT: Record<string, number> = {
  [TaskStatus.COMPLETED]: 0,
  [TaskStatus.FAILED]: 1,
  [TaskStatus.AWAITING_APPROVAL]: 3,
  [TaskStatus.BLOCKED]: 4,
  [TaskStatus.PAUSED]: 5,
  [TaskStatus.CANCELLED]: 130,
};

const USAGE = "Usage: npm run vanta -- task run <file.json> | task status [id] | task resume <id>\n";

export function formatTask(t: TaskRecord): string {
  const lines = [
    `task ${t.id} (${t.name}): ${t.status}${t.statusReason ? ` — ${t.statusReason}` : ""}`,
    `  usage: attempts ${t.usage.attemptsTotal}/${t.limits.maxAttemptsTotal}, tool calls ${t.usage.toolCalls}/${t.limits.maxToolCalls}, active ${Math.round(t.usage.activeMs / 1000)}s/${Math.round(t.limits.maxDurationMs / 1000)}s`,
  ];
  for (const s of t.steps) {
    const extra = s.outcomeUnknown ? " outcomeUnknown=true" : "";
    const out = s.output !== undefined ? ` → ${JSON.stringify(s.output.length > 200 ? `${s.output.slice(0, 200)}…` : s.output)}` : "";
    lines.push(`  - ${s.id} [${s.kind}] ${s.status} (attempts ${s.attempts})${extra}${s.error ? ` error: ${s.error}` : ""}${out}`);
  }
  return `${lines.join("\n")}\n`;
}

function explain(t: TaskRecord, autonomyLevel: number): string {
  if (t.status === TaskStatus.AWAITING_APPROVAL)
    return (
      `[vanta] AWAITING_APPROVAL: the pending tool step was NOT executed (autonomy ${autonomyLevel}). ` +
      `Phase 2 has no approval mechanism. \`task resume ${t.id}\` re-checks the current policy and executes only if it permits the step. ` +
      `Changing VANTA_AUTONOMY_LEVEL is a deliberate configuration change for the whole process, not a per-step approval.\n`
    );
  if (t.status === TaskStatus.BLOCKED)
    return `[vanta] BLOCKED: a step's outcome is unknown (outcomeUnknown=true). It will not be retried or re-executed. Human resolution is required (not yet supported, IDEA-009).\n`;
  return "";
}

export async function taskMain(argv: string[], engine: () => Promise<TaskEngine>, autonomyLevel: number): Promise<number> {
  const [cmd, arg] = argv;
  if (cmd === "status") {
    const e = await engine();
    if (arg) process.stdout.write(formatTask(e.get(arg)));
    else for (const t of e.list()) process.stdout.write(`${t.id}  ${t.status}  ${t.name}\n`);
    return 0;
  }
  if ((cmd === "run" || cmd === "resume") && arg) {
    const e = await engine();
    let id: string;
    if (cmd === "run") {
      const def = JSON.parse(readFileSync(arg, "utf8")) as unknown;
      id = e.create(def).id;
      process.stderr.write(`[vanta] created task ${id}\n`);
    } else id = arg;
    const onSigint = () => {
      process.stderr.write("[vanta] cancelling…\n");
      void e.cancel(id);
    };
    process.on("SIGINT", onSigint);
    try {
      const t = cmd === "run" ? await e.start(id) : await e.resume(id);
      process.stdout.write(formatTask(t));
      process.stderr.write(explain(t, autonomyLevel));
      return TASK_EXIT[t.status] ?? 1;
    } finally {
      process.off("SIGINT", onSigint);
    }
  }
  process.stderr.write(USAGE);
  return 64;
}

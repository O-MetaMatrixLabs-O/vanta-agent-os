/**
 * `vanta task …` subcommands (Phase 2 ADR-014 + Stage 3 ADR-017 CLI lifecycle).
 *
 *   npm run vanta -- task run examples/tasks/time-pair.json
 *   npm run vanta -- task status [id]
 *   npm run vanta -- task resume <id>
 *   npm run vanta -- task pause <id>
 *   npm run vanta -- task approvals [id]
 *   npm run vanta -- task request-approval <id> <step> [--ttl <seconds>]
 *   npm run vanta -- task approve <id> <step> --hash <prefix>
 *   npm run vanta -- task reject <id> <step> [--reason <text>]
 *   npm run vanta -- task revoke <id> <approvalId> [--reason <text>]
 *
 * Ctrl-C / SIGTERM cancel a running task cooperatively.
 * run/resume exit codes: COMPLETED 0, FAILED 1, AWAITING_APPROVAL 3,
 * BLOCKED 4, PAUSED 5, CANCELLED 130. pause & approval commands: ok 0,
 * invalid state / ineligible / mismatch / expired 6. Lock held: 7. Usage: 64.
 */

import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { clampLoopLimit, loadLoopLimits, type LoopLimits } from "./config/schema.js";
import { CanonicalizationError, canonicalize, parseStrictJson } from "./security/canonicalization.js";
import type { PolicySnapshot } from "./security/policy-snapshot.js";
import { TaskEngineError, type TaskEngine } from "./tasks/engine.js";
import { TaskLockedError } from "./tasks/store.js";
import { TaskStatus, type ApprovalApprover, type TaskApprovalEntry, type TaskRecord } from "./tasks/types.js";

export const TASK_EXIT: Record<string, number> = {
  [TaskStatus.COMPLETED]: 0,
  [TaskStatus.FAILED]: 1,
  [TaskStatus.AWAITING_APPROVAL]: 3,
  [TaskStatus.BLOCKED]: 4,
  [TaskStatus.PAUSED]: 5,
  [TaskStatus.CANCELLED]: 130,
};

const USAGE =
  "Usage: npm run vanta -- task run <file.json> | task goal \"<goal>\" [--max-cycles <n>] [--max-tokens <n>] [--name <text>] | task status [id] | task resume <id> | task pause <id> | " +
  "task approvals [id] | task request-approval <id> <step> [--ttl <sec>] | " +
  "task approve <id> <step> --hash <prefix> | task reject <id> <step> [--reason <text>] | " +
  "task revoke <id> <approvalId> [--reason <text>]\n";

export const EXIT_INVALID_STATE = 6;
export const EXIT_LOCKED = 7;

/**
 * Escape control characters, DEL, non-ASCII, and all Unicode bidi overrides
 * (\u202a-\u202e, \u2066-\u2069, \u200e/\u200f, etc.) as \uXXXX for safe CLI display.
 */
export function escapeForDisplay(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += text[i];
    }
  }
  return out;
}

export function localApprover(): ApprovalApprover {
  let user = "unknown";
  try {
    user = userInfo().username;
  } catch {
    user = process.env.USER ?? "unknown";
  }
  return { kind: "local_cli", user, host: hostname(), pid: process.pid };
}

export function formatApproval(
  rec: TaskApprovalEntry,
  opts: { now: number; ceiling: number; autonomyLevel: number },
): string {
  const e = rec.envelope;
  const expiredNote =
    (rec.state === "PENDING" || rec.state === "GRANTED") && opts.now >= rec.expiresAt ? " [EXPIRED]" : "";
  const remainingSec = Math.max(0, Math.round((rec.expiresAt - opts.now) / 1000));
  const toolDesc =
    e.tool.source === "mcp"
      ? `${e.tool.name} (source=mcp, server=${e.tool.serverId}, serverTool=${e.tool.serverToolName})`
      : `${e.tool.name} (source=native)`;
  const schemaStatus = rec.schemaCheck
    ? rec.schemaCheck.ok
      ? "ok (informational only)"
      : `INVALID: ${(rec.schemaCheck.errors ?? []).join("; ")} (informational only)`
    : "not recorded";
  const provEntries = Object.entries(e.provenance)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, labels]) => `${escapeForDisplay(k)}: [${labels.join(", ")}]`)
    .join("; ");
  const canonicalArgs = escapeForDisplay(canonicalize(e.args));

  const lines = [
    `approval ${rec.approvalId}: ${rec.state}${expiredNote}  step=${e.step.stepId} attempt=${e.step.attempt}`,
    `  tool: ${escapeForDisplay(toolDesc)}`,
    `  risk: ${e.riskLevel} (ceiling ${opts.ceiling})  idempotent: ${e.idempotent}`,
    `  schemaHash: ${e.tool.schemaHash}  schemaCheck: ${schemaStatus}`,
    `  args (canonical): ${canonicalArgs}`,
    `  provenance: ${provEntries || "(none)"}`,
    `  bindingHash: ${rec.bindingHash}  (prefix: ${rec.bindingHash.slice(0, 12)})`,
    `  expiresAt: ${new Date(rec.expiresAt).toISOString()} (${remainingSec}s remaining)`,
    `  policy: autonomy=${opts.autonomyLevel}, ceiling=${opts.ceiling}, fingerprint=${e.policyFingerprint}`,
  ];
  if (rec.approver) {
    lines.push(`  approver: ${rec.approver.user}@${rec.approver.host} (pid ${rec.approver.pid})`);
  }
  if (rec.reason) {
    lines.push(`  reason: ${escapeForDisplay(rec.reason)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatTask(t: TaskRecord): string {
  const modeTag = t.mode === "goal" ? " [goal]" : "";
  const lines = [
    `task ${t.id} (${escapeForDisplay(t.name)})${modeTag}: ${t.status}${t.statusReason ? ` — ${escapeForDisplay(t.statusReason)}` : ""}${t.simulated ? " [SIMULATED: contains dry-run steps that were NOT executed]" : ""}`,
    `  usage: attempts ${t.usage.attemptsTotal}/${t.limits.maxAttemptsTotal}, tool calls ${t.usage.toolCalls}/${t.limits.maxToolCalls}, active ${Math.round(t.usage.activeMs / 1000)}s/${Math.round(t.limits.maxDurationMs / 1000)}s`,
  ];
  if (t.mode === "goal") {
    if (t.goal) lines.push(`  goal: ${escapeForDisplay(t.goal)}`);
    if (t.loopLimits && t.loopUsage) {
      lines.push(
        `  loop: cycles ${t.loopUsage.cycles}/${t.loopLimits.maxCycles}, modelCalls ${t.loopUsage.modelCalls}/${t.loopLimits.maxModelCalls}, tokens ${t.loopUsage.tokensUsed}/${t.loopLimits.maxTokens}, consecutiveErrors ${t.loopUsage.consecutiveErrors}/${t.loopLimits.maxConsecutiveErrors}`,
      );
    }
    if (t.stopReason) lines.push(`  stopReason: ${escapeForDisplay(t.stopReason)}`);
    if (t.finalAnswer !== undefined) lines.push(`  answer: ${escapeForDisplay(t.finalAnswer)}`);
  }
  for (const s of t.steps) {
    const extra =
      (s.outcomeUnknown ? " outcomeUnknown=true" : "") +
      (s.simulated ? " SIMULATED (dry-run; not executed)" : "") +
      (s.usedSimulatedInput ? " input-from-simulated-step" : "");
    const out = s.output !== undefined ? ` → ${JSON.stringify(s.output.length > 200 ? `${s.output.slice(0, 200)}…` : s.output)}` : "";
    lines.push(`  - ${s.id} [${s.kind}] ${s.status} (attempts ${s.attempts})${extra}${s.error ? ` error: ${s.error}` : ""}${out}`);
    if (s.lastAuthorization) {
      const a = s.lastAuthorization;
      const appPart = a.approvalId ? `, approval=${escapeForDisplay(a.approvalId)}` : "";
      const hashPart = a.argHash ? `, argHash=${a.argHash.slice(0, 12)}` : "";
      lines.push(`    auth: ${escapeForDisplay(a.decision)} (${escapeForDisplay(a.rule)}, risk=${a.riskLevel ?? "unknown"}, autonomy=${a.autonomyLevel}${appPart}${hashPart})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function explain(t: TaskRecord, autonomyLevel: number): string {
  if (t.status === TaskStatus.AWAITING_APPROVAL)
    return (
      `[vanta] AWAITING_APPROVAL: the pending tool step was NOT executed (autonomy ${autonomyLevel}). ` +
      `Inspect with \`task approvals ${t.id}\`. \`task resume ${t.id}\` re-checks the current policy and executes only if permitted. ` +
      `Changing VANTA_AUTONOMY_LEVEL is a deliberate configuration change for the whole process, not a per-step approval.\n`
    );
  if (t.status === TaskStatus.BLOCKED)
    return `[vanta] BLOCKED: a step's outcome is unknown (outcomeUnknown=true). It will not be retried or re-executed. Human resolution is required (not yet supported, IDEA-009).\n`;
  return "";
}

/**
 * `policy` is the same frozen snapshot the Permission Engine was built from, so the
 * displayed autonomy and ceiling equal the enforced ones (Stage 0 / Stage 3). A bare
 * number is still accepted for backward compatibility (tests); production passes the snapshot.
 */
/**
 * Parse `vanta task goal "<goal>" [--max-cycles <n>] [--max-tokens <n>] [--name <text>]`.
 * Clamps numeric overrides strictly via clampLoopLimit (P4-D5); rejects unknown/forbidden flags.
 */
export function parseGoalCliArgs(
  argvAfterCmd: string[],
  baseLimits: LoopLimits = loadLoopLimits(),
): { ok: true; goal: string; name?: string; loopLimits: LoopLimits } | { ok: false; error: string } {
  const [goalRaw, ...rest] = argvAfterCmd;
  if (!goalRaw || goalRaw.startsWith("--") || goalRaw.trim().length === 0) {
    return { ok: false, error: USAGE };
  }
  const flags = parseFlags(rest, new Set(["--max-cycles", "--max-tokens", "--name"]));
  if (!flags) return { ok: false, error: USAGE };
  const limits: LoopLimits = { ...baseLimits };
  if (flags["--max-cycles"] !== undefined) {
    const n = Number(flags["--max-cycles"]);
    if (!Number.isInteger(n) || n <= 0) {
      return { ok: false, error: "[vanta] --max-cycles must be a positive integer\n" };
    }
    limits.maxCycles = clampLoopLimit("maxCycles", n);
  }
  if (flags["--max-tokens"] !== undefined) {
    const n = Number(flags["--max-tokens"]);
    if (!Number.isInteger(n) || n <= 0) {
      return { ok: false, error: "[vanta] --max-tokens must be a positive integer\n" };
    }
    limits.maxTokens = clampLoopLimit("maxTokens", n);
  }
  const name = flags["--name"]?.trim();
  return { ok: true, goal: goalRaw.trim(), ...(name ? { name } : {}), loopLimits: limits };
}

export async function taskMain(
  argv: string[],
  engine: () => Promise<TaskEngine>,
  policy: Pick<PolicySnapshot, "autonomyLevel" | "approvalMaxRisk"> | Pick<PolicySnapshot, "autonomyLevel"> | number,
  defaultLoopLimits?: LoopLimits,
): Promise<number> {
  const autonomyLevel = typeof policy === "number" ? policy : policy.autonomyLevel;
  const ceiling = typeof policy === "number" ? 2 : "approvalMaxRisk" in policy ? policy.approvalMaxRisk : 2;
  try {
    return await taskCommand(argv, engine, autonomyLevel, ceiling, defaultLoopLimits);
  } catch (err) {
    if (err instanceof TaskLockedError) {
      process.stderr.write(`[vanta] ${err.message}\n`);
      return EXIT_LOCKED;
    }
    throw err;
  }
}

function parseFlags(rest: string[], allowed: ReadonlySet<string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i]!;
    if (!allowed.has(k) || i + 1 >= rest.length) return null;
    out[k] = rest[++i]!;
  }
  return out;
}

async function taskCommand(argv: string[], engine: () => Promise<TaskEngine>, autonomyLevel: number, ceiling: number, defaultLoopLimits?: LoopLimits): Promise<number> {
  const [cmd, arg, arg2, ...rest] = argv;

  if (cmd === "approvals") {
    if (arg2 !== undefined) {
      process.stderr.write(USAGE);
      return 64;
    }
    const e = await engine();
    if (arg) {
      const { task, approvals, now } = e.listApprovals(arg);
      if (approvals.length === 0) {
        process.stdout.write(`task ${task.id} (${task.status}): no approvals recorded.\n`);
      } else {
        for (const rec of approvals) {
          process.stdout.write(formatApproval(rec, { now, ceiling, autonomyLevel }));
        }
      }
      return 0;
    }
    for (const t of e.list()) {
      const { approvals, now } = e.listApprovals(t.id);
      for (const rec of approvals) {
        const exp = (rec.state === "PENDING" || rec.state === "GRANTED") && now >= rec.expiresAt ? " [EXPIRED]" : "";
        process.stdout.write(`${t.id}  ${rec.approvalId}  ${rec.envelope.step.stepId}#${rec.envelope.step.attempt}  ${rec.state}${exp}  ${rec.bindingHash.slice(0, 12)}\n`);
      }
    }
    return 0;
  }

  if (cmd === "request-approval" && arg && arg2) {
    const flags = parseFlags(rest, new Set(["--ttl"]));
    if (!flags) {
      process.stderr.write(USAGE);
      return 64;
    }
    let ttlMs: number | undefined;
    if (flags["--ttl"] !== undefined) {
      const sec = Number(flags["--ttl"]);
      if (!Number.isInteger(sec) || sec <= 0) {
        process.stderr.write("[vanta] --ttl must be a positive integer number of seconds\n");
        return 64;
      }
      ttlMs = sec * 1000;
    }
    const e = await engine();
    try {
      const rec = await e.requestApproval(arg, arg2, { ttlMs });
      process.stdout.write(formatApproval(rec, { now: rec.requestedAt, ceiling, autonomyLevel }));
      return 0;
    } catch (err) {
      if (err instanceof TaskEngineError) {
        process.stderr.write(`[vanta] ${err.message}\n`);
        return EXIT_INVALID_STATE;
      }
      throw err;
    }
  }

  if (cmd === "approve" && arg && arg2) {
    const flags = parseFlags(rest, new Set(["--hash"]));
    if (!flags || !flags["--hash"]) {
      process.stderr.write(USAGE);
      return 64;
    }
    const e = await engine();
    try {
      const rec = await e.approve(arg, arg2, flags["--hash"], localApprover());
      process.stdout.write(formatApproval(rec, { now: Date.now(), ceiling, autonomyLevel }));
      process.stderr.write(`[vanta] approval ${rec.approvalId} GRANTED (task ${arg} remains AWAITING_APPROVAL; run \`task resume ${arg}\` explicitly).\n`);
      return 0;
    } catch (err) {
      if (err instanceof TaskEngineError) {
        process.stderr.write(`[vanta] ${err.message}\n`);
        return EXIT_INVALID_STATE;
      }
      throw err;
    }
  }

  if (cmd === "reject" && arg && arg2) {
    const flags = parseFlags(rest, new Set(["--reason"]));
    if (!flags) {
      process.stderr.write(USAGE);
      return 64;
    }
    const e = await engine();
    try {
      const rec = await e.reject(arg, arg2, localApprover(), flags["--reason"]);
      process.stdout.write(formatApproval(rec, { now: Date.now(), ceiling, autonomyLevel }));
      return 0;
    } catch (err) {
      if (err instanceof TaskEngineError) {
        process.stderr.write(`[vanta] ${err.message}\n`);
        return EXIT_INVALID_STATE;
      }
      throw err;
    }
  }

  if (cmd === "revoke" && arg && arg2) {
    const flags = parseFlags(rest, new Set(["--reason"]));
    if (!flags) {
      process.stderr.write(USAGE);
      return 64;
    }
    const e = await engine();
    try {
      const rec = await e.revoke(arg, arg2, localApprover(), flags["--reason"]);
      process.stdout.write(formatApproval(rec, { now: Date.now(), ceiling, autonomyLevel }));
      return 0;
    } catch (err) {
      if (err instanceof TaskEngineError) {
        process.stderr.write(`[vanta] ${err.message}\n`);
        return EXIT_INVALID_STATE;
      }
      throw err;
    }
  }

  if (cmd === "pause" && arg) {
    const e = await engine();
    try {
      const r = await e.pause(arg);
      if (r.kind === "requested")
        process.stderr.write(`[vanta] pause requested for ${arg}: it is running in another process and pauses at its next step boundary. An in-flight step is not interrupted. Check with \`task status ${arg}\`.\n`);
      else if (r.kind === "noop") process.stderr.write(`[vanta] ${arg} is already PAUSED.\n`);
      else {
        process.stdout.write(formatTask(r.task));
        process.stderr.write(`[vanta] ${arg} was not running (owner gone); recovered → ${r.status}.\n${explain(r.task, autonomyLevel)}`);
        if (r.status === TaskStatus.BLOCKED) return TASK_EXIT[TaskStatus.BLOCKED]!;
      }
      return 0;
    } catch (err) {
      if (err instanceof TaskEngineError) {
        process.stderr.write(`[vanta] ${err.message}\n`);
        return EXIT_INVALID_STATE;
      }
      throw err;
    }
  }
  if (cmd === "status") {
    const e = await engine();
    if (arg) process.stdout.write(formatTask(e.get(arg)));
    else for (const t of e.list()) process.stdout.write(`${t.id}  ${t.status}${t.mode === "goal" ? " [goal]" : ""}  ${escapeForDisplay(t.name)}\n`);
    return 0;
  }
  if (cmd === "goal") {
    const parsed = parseGoalCliArgs(argv.slice(1), defaultLoopLimits ?? loadLoopLimits());
    if (!parsed.ok) {
      process.stderr.write(parsed.error);
      return 64;
    }
    const e = await engine();
    const id = e.createGoal({ goal: parsed.goal, name: parsed.name, loopLimits: parsed.loopLimits }).id;
    process.stderr.write(`[vanta] created goal task ${id}\n`);
    const onSigint = () => {
      process.stderr.write("[vanta] cancelling…\n");
      void e.cancel(id);
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigint);
    try {
      const t = await e.start(id);
      process.stdout.write(formatTask(t));
      process.stderr.write(explain(t, autonomyLevel));
      return TASK_EXIT[t.status] ?? 1;
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigint);
    }
  }
  if ((cmd === "run" || cmd === "resume") && arg) {
    const e = await engine();
    let id: string;
    if (cmd === "run") {
      let def: unknown;
      try {
        // Stage 3 S3-D5 (ADR-017 B2 / SA-11): strict JSON parser rejects duplicate keys.
        def = parseStrictJson(readFileSync(arg, "utf8"));
      } catch (err) {
        if (err instanceof CanonicalizationError) {
          process.stderr.write(`[vanta] invalid task JSON (${err.code}): ${err.message}\n`);
          return 1;
        }
        throw err;
      }
      id = e.create(def).id;
      process.stderr.write(`[vanta] created task ${id}\n`);
    } else id = arg;
    const onSigint = () => {
      process.stderr.write("[vanta] cancelling…\n");
      void e.cancel(id);
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigint);
    try {
      const t = cmd === "run" ? await e.start(id) : await e.resume(id);
      process.stdout.write(formatTask(t));
      process.stderr.write(explain(t, autonomyLevel));
      return TASK_EXIT[t.status] ?? 1;
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigint);
    }
  }
  process.stderr.write(USAGE);
  return 64;
}

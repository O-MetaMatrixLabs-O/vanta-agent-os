# ADR-014: Phase 2 (Task Engine), smallest viable bounded multi-step task execution

- **Date:** 2026-10-07
- **Status:** **Proposed — awaiting owner approval.** Planning only. Nothing in this ADR is implemented. Production code and behavior are unchanged.
- **Author:** prepared for Matthew Marinelli (MetaMatrix Labs LLC)
- **Builds on:** ADR-004 (MCP boundary), ADR-005 (Permission Engine owns authorization), ADR-006 (phase discipline), ADR-011 (bounded tool round), ADR-012 rev. 2026-10-07 (risk ≠ autonomy; pipeline ordering)

Labels used throughout:
- **REQUIRED FOR PHASE 2:** the minimum needed to execute one bounded multi-step task safely.
- **PROPOSED:** reasonable additions that need an explicit owner decision, otherwise left out.
- **DEFERRED:** explicitly out of scope for Phase 2.

---

## 0. Open question: roadmap numbering (owner decides; not edited here)

`ROADMAP.md` lists **Phase 2 = Tool System** and **Phase 3 = Task Engine**. This proposal follows Matthew's wording and calls the Task Engine **Phase 2**.

An honest assessment of the original Phase 2 (Tool System) success criteria against what was merged in Phase 1:

| Original Phase 2 criterion | Status after Phase 1 merge |
|---|---|
| Risk LEVEL 0–4 enforced on all registered tools | **Done.** Locally assigned risk, `riskClassified`, and unclassified → denied (ADR-012) |
| Permission decisions unit-tested across autonomy levels | **Done.** `tests/permissions.test.ts` covers the full decision table; `permission-policy.test.ts` covers P1–P5 |
| Orchestrator fail-closed for unknown / denied tools | **Done.** Unknown → `denied`; executor spies show zero calls |
| Dry-run path verified for write-class tools | **Partially done.** Verified with a test-fixture write tool. No real write-class tool exists |
| Integration tests with mock MCP server | **Done.** In-memory and stdio, plus a faulty fixture server |

What is genuinely **still open** from the "Tool System" theme exists only as PROPOSED ideas, not as roadmap commitments: interactive approval (IDEA-005), a declarative MCP config (IDEA-006), tool-output hardening (IDEA-007), the SDK v2 migration (IDEA-004), and real native or write-class tools.

**Options for Matthew:**
- **(a)** Swap Phases 2 and 3 in ROADMAP.md (Task Engine becomes 2, Tool System becomes 3).
- **(b)** Mark the original Phase 2 criteria as "met in Phase 1", retitle Phase 2 to Task Engine, and fold the remaining Tool System ideas into later phases when approved.
- **(c)** Keep the numbering and call this work Phase 3.

The assessment above favors **(b)**, but this ADR does not edit the roadmap.

---

## 1. Task state machine

### Decision (REQUIRED FOR PHASE 2)

Reuse the existing `TaskStatus` enum values. Do not add or rename values. Phase 2 uses a minimal subset:

| Requested concept | Phase 2 state (existing enum value) | Notes |
|---|---|---|
| queued | `CREATED` | Task persisted and not yet started |
| running | `EXECUTING` | Engine is executing steps (per-step detail lives in the step record) |
| paused | `PAUSED` | Cooperative; takes effect at a step boundary |
| waiting-for-approval | `AWAITING_APPROVAL` | A tool step returned `approval_required` |
| needs owner attention | `BLOCKED` | Recovery found a step whose outcome is unknown and that must not be re-run automatically |
| failed | `FAILED` | Terminal |
| cancelled | `CANCELLED` | Terminal |
| completed | `COMPLETED` | Terminal |

**Unused in Phase 2 (kept in the enum, reserved):**
- `PLANNING` is DEFERRED to Phase 4, which brings model-driven planning.
- `OBSERVING` and `EVALUATING` are merged into `EXECUTING`; observation and evaluation happen per step inside the engine.
- `RETRYING` is merged into step-level `attempt` counters. A retry is a property of a step attempt, not a task state, which avoids state churn and extra persistence writes.

**Terminal states:** `COMPLETED`, `FAILED`, `CANCELLED`. Nothing leaves a terminal state.

### Allowed transitions (REQUIRED FOR PHASE 2)

| From | To | Trigger |
|---|---|---|
| CREATED | EXECUTING | explicit `start(taskId)` |
| CREATED | CANCELLED | `cancel(taskId)` |
| EXECUTING | COMPLETED | all steps `SUCCEEDED` |
| EXECUTING | FAILED | non-retryable step failure, retries exhausted, or budget exceeded |
| EXECUTING | AWAITING_APPROVAL | a tool step returned `approval_required` |
| EXECUTING | PAUSED | `pause(taskId)` (applied at the next step boundary), or crash recovery when the in-flight step is safe to re-run |
| EXECUTING | BLOCKED | crash recovery or cancellation found a step with outcome unknown that is non-idempotent |
| EXECUTING | CANCELLED | `cancel(taskId)` (cooperative abort) |
| PAUSED | EXECUTING | explicit `resume(taskId)` |
| PAUSED | CANCELLED | `cancel(taskId)` |
| AWAITING_APPROVAL | EXECUTING | explicit `resume(taskId)`; permission is **re-evaluated** and may immediately return to AWAITING_APPROVAL (§7) |
| AWAITING_APPROVAL | CANCELLED | `cancel(taskId)` |
| BLOCKED | FAILED | explicit owner `fail(taskId)` |
| BLOCKED | CANCELLED | `cancel(taskId)` |

### Forbidden transitions (enforced by a pure `transition()` function; any other pair throws)

- Any transition **out of** `COMPLETED`, `FAILED`, or `CANCELLED`.
- `CREATED → COMPLETED / FAILED / PAUSED / AWAITING_APPROVAL / BLOCKED`: a task must start executing first.
- `AWAITING_APPROVAL → COMPLETED`, or `PAUSED → COMPLETED`: completion only happens from `EXECUTING`.
- `BLOCKED → EXECUTING`: there is no automatic or plain resume out of BLOCKED in Phase 2. Owner resolution of unknown outcomes is PROPOSED as IDEA-009.
- Any transition into `PLANNING`, `OBSERVING`, `EVALUATING`, or `RETRYING` (reserved in Phase 2).

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> EXECUTING: start
    CREATED --> CANCELLED: cancel
    EXECUTING --> COMPLETED: all steps succeeded
    EXECUTING --> FAILED: non-retryable / retries or budget exhausted
    EXECUTING --> AWAITING_APPROVAL: approval_required
    EXECUTING --> PAUSED: pause (step boundary) / safe recovery
    EXECUTING --> BLOCKED: outcome unknown (non-idempotent)
    EXECUTING --> CANCELLED: cancel
    PAUSED --> EXECUTING: resume
    PAUSED --> CANCELLED: cancel
    AWAITING_APPROVAL --> EXECUTING: resume (permission re-evaluated)
    AWAITING_APPROVAL --> CANCELLED: cancel
    BLOCKED --> FAILED: owner fail
    BLOCKED --> CANCELLED: cancel
    COMPLETED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

### Step statuses (REQUIRED FOR PHASE 2)

`PENDING → RUNNING → SUCCEEDED | FAILED | AWAITING_APPROVAL | OUTCOME_UNKNOWN | CANCELLED`.

- `RUNNING` means an **intent record** has been durably written for the current attempt.
- A retry moves a step from `FAILED` (retryable) back to `RUNNING` with `attempt + 1`. A retry never happens from `OUTCOME_UNKNOWN` unless the step is idempotent (§6).

---

## 2. Persistence

### What must survive a restart (REQUIRED FOR PHASE 2)

- Task record: id, status, goal, budget, created/updated timestamps, error.
- The step list as declared at creation (immutable after creation), plus each step's status.
- Per-step attempt count, and the last result summary (status, error, truncated output).
- Checkpoints: an intent record and a result record for every attempt.
- An idempotency key per attempt (`<taskId>:<stepId>:<attempt>`).
- Budgets consumed: steps run, attempts used, tool calls executed, active wall-clock milliseconds.
- Audit: every permission decision (kind, rule, reason) returned for each attempt.

### Mechanism (REQUIRED FOR PHASE 2): no database

```
$VANTA_DATA_DIR/
  vanta.lock                      # single-writer lock (O_EXCL create; contains pid + start time)
  tasks/<taskId>/
    events.jsonl                  # append-only, source of truth; one JSON event per line
    task.json                     # derived snapshot (atomic write); rebuildable from events
```

- **events.jsonl is authoritative.** Each event is `{ seq, ts, type, taskId, ...payload }`. Events are appended with `fs.appendFile` followed by `fsync`. State is rebuilt by a **pure reducer**, `reduce(events) → TaskRecord`, which is easy to test and audit.
- **task.json is a snapshot** for fast reads (status listing). It is written atomically: write `task.json.tmp`, `fsync(file)`, `rename()` over `task.json`, then `fsync(dir)`. On load, if task.json is missing, unparseable, or has `seq` lower than the last event, it is rebuilt from events.
- **Torn writes:** a truncated *final* line in events.jsonl (crash mid-append) is ignored and logged. A corrupt line in the *middle* is a store error: the task is reported as unreadable and is never executed.
- **Why no database:** one process, one active task, tens of events per task. JSONL plus atomic rename needs zero dependencies, can be inspected with `cat`, works on Pi OS and Termux, and maps directly onto an audit log. SQLite would add a native module, which matters for ARM builds and Termux, and gives no benefit at this scale. A database is DEFERRED.
- **SD-card wear / Pi:** about 3–4 small fsync'd writes per step attempt (intent event, result event, snapshot), plus one write per task transition. That is negligible for flash wear compared with OS logging. There is no periodic polling write. Compaction and retention are PROPOSED (IDEA-012).
- **Single writer (REQUIRED):** one Vanta process owns `VANTA_DATA_DIR`. `vanta.lock` is created with `O_EXCL`. If the lock exists, the engine refuses to start with a clear message that shows the pid. Automatic stale-lock detection (checking whether the pid is still alive) is PROPOSED; the Phase 2 manual remedy is documented ("delete the lock if no Vanta process is running").

---

## 3. Execution model

### Placement (REQUIRED FOR PHASE 2)

```
CLI (composition root)
  └─ TaskEngine (src/tasks/engine.ts)
       ├─ TaskStore            (src/tasks/store.ts: JSONL + snapshot; no other I/O)
       ├─ ToolOrchestrator     (interface: existing; the ONLY path to tools)
       │     └─ PermissionEngine (authoritative, unchanged ADR-012 policy)
       │     └─ ToolExecutor → SdkMcpGateway (engine never sees it)
       ├─ VantaRuntime         (for model steps, toolsEnabled: false)
       ├─ Clock                (injectable; fake in tests)
       └─ Logger
```

- **TaskEngine has no direct MCP access.** It must not import `src/mcp/**`, `model/providers/**`, or `tools/permissions.ts` (other than types). It cannot construct or forge an `allow` decision; it only *reads* the `permission` field returned by the orchestrator. Every tool step is a `ToolOrchestrator.invoke()` call, so the ADR-012 pipeline (identify → permission → authorization decision → validation → execution) runs **on every attempt**. An architecture test enforces these import rules.
- **No change to ADR-011:** model steps call `VantaRuntime.runTurn(prompt, { toolsEnabled: false })`. Tool use inside a model step is therefore impossible, and all tool calls are explicit, counted steps.

### Step definition (REQUIRED FOR PHASE 2): explicit, pre-declared plan

Steps are supplied **at task creation** as an explicit, immutable list. There is no model-generated planning in Phase 2; it is DEFERRED to Phase 4 (autonomous loop).

- **Why:** this is the smallest thing that proves bounded multi-step execution, persistence, retry, recovery, cancellation, and approval stops. Every step is visible and auditable before anything runs. Planning quality of small local models is a separate problem that this engine should not depend on.
- **Step kinds:**
  - `tool` (REQUIRED): `{ kind: "tool", id, toolName, args }`, with literal JSON arguments.
  - `model` (REQUIRED, minimal): `{ kind: "model", id, prompt }`. It runs with tools disabled. The engine automatically appends a bounded, JSON-serialized summary of the **previous steps' results** (status plus truncated output) to the prompt. This proves multi-step data flow (e.g. `get_time(UTC)` → `get_time(Asia/Tokyo)` → "summarize both") without a templating language.
  - Templated argument passing between tool steps (`{{steps.s1.output}}`) is PROPOSED (IDEA-011).
- **Sequential only.** Steps run strictly in declared order, one at a time. There are no branches, conditionals, or loops. Parallel steps are DEFERRED.

---

## 4. Failure and retry

### Classification (REQUIRED FOR PHASE 2)

| Outcome (existing status / error) | Retryable? | Result |
|---|---|---|
| Tool `success` | n/a | step SUCCEEDED |
| Tool `denied` (incl. unknown tool, unclassified, deny/allow list, risk > autonomy) | **No** | step FAILED → task FAILED |
| Tool `approval_required` | **No** (not a failure) | step and task AWAITING_APPROVAL (§7) |
| Tool `invalid_arguments` | **No** | step FAILED → task FAILED (the args are literal; retrying cannot help) |
| Tool `tool_error` (MCP `isError` / handler threw) | **No** by default | step FAILED. A per-tool `retryableErrors` flag is PROPOSED |
| Tool `timeout` | **Only if the tool is idempotent** (§6); otherwise the outcome is unknown | idempotent → retry; non-idempotent → step OUTCOME_UNKNOWN → task BLOCKED |
| `skipped` (cap) | n/a | cannot occur; tool steps are single calls |
| Model `ModelError`: `UNAVAILABLE`, `TIMEOUT`, `HTTP_ERROR` with status ≥ 500 | **Yes** (model calls have no side effects) | retry with backoff |
| Model `MODEL_NOT_FOUND`, `UNSUPPORTED`, `INVALID_RESPONSE`, `CONTEXT_OVERFLOW`, other `HTTP_ERROR` | **No** | step FAILED |
| Abort or cancel | n/a | §5 |

Rationale: a tool timeout or transport break means the tool **may have run**. For anything non-idempotent, retrying could duplicate a side effect. Phase 1 only has `get_time` (idempotent), but the rule must be right before write tools exist.

### Limits and backoff (REQUIRED FOR PHASE 2; defaults are open question Q4)

- Per step: `maxAttempts` defaults to **2** (one retry), with a hard cap of **3**.
- Per task: `maxAttemptsTotal` defaults to **10**, with a hard cap of **20**.
- Backoff: exponential, `1s × 2^(attempt-1)`, capped at **8s**, without jitter, using an injected `Clock` so tests are instant. Backoff sleeps are abortable by cancel.

### Global budgets (REQUIRED FOR PHASE 2)

These extend the existing `TaskBudget` (`maxSteps`, `maxDurationMs` already exist):

| Budget | Default | Hard cap | Exceeded → |
|---|---|---|---|
| `maxSteps` (declared steps) | 10 | 20 | rejected at creation |
| `maxAttemptsTotal` | 10 | 20 | task FAILED (`budget_exceeded`) |
| `maxToolCalls` (executed tool invocations) | 10 | 20 | task FAILED (`budget_exceeded`) |
| `maxDurationMs` (active execution time, summed across runs) | 10 min | 60 min | in-flight step aborted (treated as cancel-by-budget), then task FAILED; if a non-idempotent step's outcome is unknown, task BLOCKED |

Budget counters are persisted, so a restart does not reset them. **No loops:** the engine walks a finite list. Total work is bounded by `steps × maxAttempts` and by the budgets, whichever is smaller.

---

## 5. Cancellation

### Cooperative cancellation (REQUIRED FOR PHASE 2)

- `cancel(taskId)` first **writes a `cancel_requested` event**, then aborts the task's `AbortController`.
- The signal is threaded through **engine → orchestrator → executor → MCP SDK request** and **engine → runtime → ModelProvider fetch**:
  - Model path: `VantaRuntime.runTurn` already accepts `signal` and passes it to the `OllamaProvider` fetch (existing code).
  - MCP path: `SdkMcpGateway.callTool` already passes `signal` into SDK `RequestOptions`. The v1 SDK then sends `notifications/cancelled` to the server where supported (existing code).
  - **Required interface addition (Phase 2 implementation, not done now):** `ToolInvocationRequest.signal?: AbortSignal`. The orchestrator must link the caller's signal to its internal timeout `AbortController`. Today it only aborts on its own timeout.
- The engine writes the outcome **after** the abort settles:
  - Abort before the executor was invoked (e.g. during backoff or a model step): step CANCELLED, task CANCELLED.
  - Abort while a tool was in flight:
    - The tool is **idempotent**: step CANCELLED, task CANCELLED.
    - The tool is **non-idempotent**: step **OUTCOME_UNKNOWN**, never recorded as success. The task becomes **CANCELLED** with `unresolvedOutcome: true` surfaced in status output and logs. (Alternative: BLOCKED; see Q5.)
- **Pause** is cooperative at step boundaries only. It never aborts an in-flight step.
- **CLI:** SIGINT/SIGTERM in the running process triggers `cancel` (REQUIRED). Cancelling from a *different* process (e.g. `vanta task cancel <id>` while another process runs it) is PROPOSED (IDEA-010), because the single-writer lock prevents a second writer.

---

## 6. Checkpointing and crash recovery

### Checkpoints (REQUIRED FOR PHASE 2)

1. **Before a step attempt (intent):** append `step_started { stepId, attempt, idempotencyKey, toolName, riskLevel, idempotent }` with fsync, update the snapshot, and only **then** call the orchestrator or runtime.
2. **After a step attempt (result):** append `step_finished { stepId, attempt, status, permission{kind,rule,reason}, error, outputSummary, latencyMs }` with fsync, then update the snapshot.
3. **Task transitions** (`task_transition { from, to, reason }`) are written before the engine acts on the new state.

An attempt that has an intent record but no result record is **outcome unknown** by definition.

### Idempotency (REQUIRED FOR PHASE 2)

- `ToolDefinition` gains a locally configured `idempotent?: boolean` (interface addition at implementation time). The default is **false**. It is set explicitly in local config, like `toolRisk`. For example, `get_time` is configured `idempotent: true`.
- A step may be re-run automatically only if the tool is **risk 0 AND explicitly `idempotent: true`**. Risk ≥ 1, or a missing flag, means **no automatic re-run**.
- Model steps are idempotent: no side effects, and tools are disabled.
- Each attempt has an idempotency key, `<taskId>:<stepId>:<attempt>`. Phase 2 **records** it in events and logs. Passing it to MCP servers (e.g. via request `_meta`) for server-side dedupe is PROPOSED.

### Recovery on startup (REQUIRED FOR PHASE 2)

`TaskEngine.open()` acquires the lock and scans `tasks/*`. For each non-terminal task:

| Found state | Last step | Recovery action |
|---|---|---|
| `EXECUTING` | Intent with no result, step idempotent | Record that attempt as `OUTCOME_UNKNOWN` (it counts against attempts), reset the step to PENDING, task → **PAUSED** (`recovered_after_crash`) |
| `EXECUTING` | Intent with no result, step **non-idempotent** | Step **OUTCOME_UNKNOWN**, task → **BLOCKED** (`needs_owner_attention`). **Never re-run automatically.** |
| `EXECUTING` | No open intent | task → PAUSED |
| `CREATED`, `PAUSED`, `AWAITING_APPROVAL`, `BLOCKED` | n/a | unchanged |

- **No automatic resume on boot (REQUIRED).** Recovery only moves tasks into safe, inspectable states. Execution restarts only on an explicit `resume(taskId)`.
- On resume, every tool step attempt goes through the orchestrator again, so **permission is re-evaluated** under the current config (§7). Nothing is cached from before the crash.

---

## 7. Autonomy and approval (ADR-012 preserved exactly)

REQUIRED FOR PHASE 2:

- The engine applies **no** policy of its own. It forwards each tool step to `ToolOrchestrator.invoke()` with `requestedBy: "system"`; `requestedBy` never changes a decision (an existing test enforces this).
- **Autonomy 0:** every tool step returns `approval_required`. The step becomes AWAITING_APPROVAL, the task becomes **AWAITING_APPROVAL**, and the engine **stops** with the state persisted. The executor is not called.
- **Autonomy N ≥ 1:** risk ≤ N runs; risk > N, unknown, and unclassified tools are `denied`, so the task FAILS.
- **Permission is evaluated at execution time, on every attempt.** It is never evaluated or cached at task creation, and it is always re-evaluated after resume or recovery.
- **No approval mechanism is invented in REQUIRED scope.** The only way past AWAITING_APPROVAL in Phase 2 is an explicit owner action: change config (e.g. restart with `VANTA_AUTONOMY_LEVEL=1`), then call `resume(taskId)`, which re-evaluates. Each resume is audited as `task_resumed { by: "owner", autonomyLevel }`. This is open question Q2.
- An interactive per-call approval channel remains **IDEA-005**. **Task-level approval resume**, which binds an approval to a specific pending step and an args hash, is PROPOSED as **IDEA-008**.
- An optional creation-time **preflight** (show the would-be decision for each step, informational only, never cached) is PROPOSED.

---

## 8. Scope control

### REQUIRED FOR PHASE 2
1. `src/tasks/types.ts`: task and step records, events, `transition()` table (pure).
2. `src/tasks/store.ts`: `FileTaskStore` (append-only JSONL with fsync, atomic snapshot, reducer, torn-tail tolerance, single-writer lockfile).
3. `src/tasks/engine.ts`: `TaskEngine` with `create`, `start`, `resume`, `pause`, `cancel`, `fail` (for BLOCKED), `get`, `list`, and `open` (recovery). Sequential execution of `tool` and `model` steps; retry, backoff, and budgets; cancellation; checkpoints.
4. Small interface additions to existing code: `ToolInvocationRequest.signal`, linked to the orchestrator's timeout controller; `ToolDefinition.idempotent` (local config, default false); `TaskBudget.maxAttemptsTotal` and `maxToolCalls`.
5. CLI: `vanta task run <task.json>` (create and start), `vanta task status [id]`, `vanta task resume <id>`. SIGINT triggers cancel.
6. Tests from §9, plus architecture tests.
7. Docs: ARCHITECTURE section, ADR updates, PROJECT_STATE, TESTING map.

### PROPOSED (owner decision needed; otherwise excluded)
- IDEA-008: task-level approval resume, bound to the pending step and args hash.
- IDEA-009: owner resolution of OUTCOME_UNKNOWN steps (`assume_done`, `rerun`, `fail`), allowing BLOCKED → EXECUTING.
- IDEA-010: cross-process task control (cancel or status from another shell) and stale-lock detection.
- IDEA-011: step output templating between tool steps.
- IDEA-012: event-log compaction and retention policy.
- Per-tool `retryableErrors` flag; passing the idempotency key to MCP `_meta`; creation-time permission preflight (informational).

### DEFERRED (not Phase 2)
Scheduler and cron; background or event-triggered tasks; model-driven planning and replanning; the autonomous loop (Phase 4); conditional or branching steps; parallel steps; multiple concurrent tasks (one task executes at a time); any database; memory (Phase 5); model routing (Phase 6); background agents (Phase 7); multi-agent (Phase 8); UI or Gateway; interactive approval (IDEA-005); the reserved enum states `PLANNING`, `OBSERVING`, `EVALUATING`, `RETRYING`.

---

## 9. Testing (minimum matrix; hermetic, fake clock, temp dir, no network)

| # | Case | Expected |
|---|---|---|
| T1 | Every allowed transition in the §1 table | `transition()` succeeds and the event is recorded |
| T2 | Every forbidden pair (incl. out of terminal states, BLOCKED → EXECUTING, reserved states) | throws `InvalidTransitionError`; nothing persisted |
| T3 | Persistence round-trip | `reduce(events)` equals the snapshot; reopening the store yields an identical record |
| T4 | Atomic snapshot write | a simulated crash after the tmp write and before rename leaves the old task.json intact; reload rebuilds from events |
| T5 | Torn final JSONL line | ignored with a warning; corrupt middle line → task unreadable and not executed |
| T6 | Lockfile | a second `open()` on the same dir fails with a clear error |
| T7 | Recovery: EXECUTING + open intent, idempotent step | attempt recorded OUTCOME_UNKNOWN; task PAUSED; **no automatic execution on open** |
| T8 | Recovery: EXECUTING + open intent, non-idempotent step | step OUTCOME_UNKNOWN; task BLOCKED; executor spy **0 calls** after open and after `resume` (resume rejected) |
| T9 | Retry limit | transient model `UNAVAILABLE` ×3 with `maxAttempts=2` → 2 attempts, then FAILED; backoff via fake clock |
| T10 | Non-retryable classes | `denied`, `invalid_arguments`, `tool_error`, `MODEL_NOT_FOUND` → exactly 1 attempt, task FAILED |
| T11 | Timeout on idempotent vs non-idempotent tool | idempotent retried; non-idempotent → OUTCOME_UNKNOWN, BLOCKED, no retry |
| T12 | Budgets | `maxToolCalls`, `maxAttemptsTotal`, `maxDurationMs` (fake clock) each stop the task → FAILED `budget_exceeded`; counters survive restart |
| T13 | Cancellation propagation | the abort reaches the mock model fetch's signal and the MCP executor's signal (fixture `slow` tool sees `signal.aborted`); task CANCELLED; `cancel_requested` written before the abort |
| T14 | Cancel during in-flight non-idempotent step | step OUTCOME_UNKNOWN (not SUCCEEDED); `unresolvedOutcome` flagged |
| T15 | Autonomy 0 | first tool step → task AWAITING_APPROVAL, persisted; executor spy **0 calls**; later steps not started |
| T16 | Permission re-check on resume | AWAITING_APPROVAL; resume at autonomy 0 → AWAITING_APPROVAL again (0 calls); resume with an engine built at autonomy 1 → step executes once |
| T17 | No duplicate execution | crash/restart and resume sequences never call the executor twice for the same successful step (spy per idempotency key) |
| T18 | Multi-step happy path (autonomy 1, explicit) | `get_time(UTC)` → `get_time(Asia/Tokyo)` → model step sees both outputs → COMPLETED |
| T19 | Architecture | `src/tasks/**` imports no `mcp/**`, `model/providers/**`, or `tools/permissions` runtime values; it never constructs a `PermissionDecision` |
| T20 | Pause | pause during step k → step k completes and step k+1 does not start; resume continues from k+1 |

CI never runs open-ended execution; all budgets in tests are tiny.

---

## Proposed module layout and interfaces (documentation only; not in `src/`)

```
src/tasks/
  types.ts      # TaskRecord, StepSpec, StepRecord, TaskEvent, transition table
  store.ts      # TaskStore interface + FileTaskStore (JSONL + atomic snapshot + lock)
  engine.ts     # TaskEngine
  clock.ts      # Clock interface + system clock (fake in tests)
```

```ts
// src/tasks/types.ts (proposal)
import type { TaskStatus, TaskBudget } from "../core/task.js";
import type { JsonValue, RiskLevel } from "../core/types.js";
import type { PermissionDecision } from "../tools/permissions.js"; // type-only

export type StepSpec =
  | { kind: "tool"; id: string; toolName: string; args: Record<string, JsonValue> }
  | { kind: "model"; id: string; prompt: string };

export type StepStatus =
  | "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED"
  | "AWAITING_APPROVAL" | "OUTCOME_UNKNOWN" | "CANCELLED";

export interface StepAttempt {
  attempt: number;
  idempotencyKey: string;            // `${taskId}:${stepId}:${attempt}`
  startedAt: string;
  finishedAt?: string;
  status?: StepStatus;               // undefined while intent is open
  permission?: Pick<PermissionDecision, "kind" | "rule" | "reason">;
  error?: string;
  outputSummary?: string;            // truncated
}

export interface StepRecord {
  spec: StepSpec;
  status: StepStatus;
  attempts: StepAttempt[];
  riskLevel?: RiskLevel;             // snapshot for audit only; never used to authorize
  idempotent: boolean;
}

export interface TaskBudgetV2 extends TaskBudget {
  maxAttemptsTotal?: number;
  maxToolCalls?: number;
}

export interface BudgetUsage {
  attempts: number;
  toolCalls: number;
  activeMs: number;
}

export interface TaskRecord {
  id: string;
  status: TaskStatus;                // Phase 2 subset only
  goal: string;
  steps: StepRecord[];
  budget: TaskBudgetV2;
  usage: BudgetUsage;
  createdAt: string;
  updatedAt: string;
  seq: number;                       // last applied event seq
  error?: string;
  unresolvedOutcome?: boolean;
}

export type TaskEvent =
  | { type: "task_created"; spec: { goal: string; steps: StepSpec[]; budget: TaskBudgetV2 } }
  | { type: "task_transition"; from: TaskStatus; to: TaskStatus; reason: string }
  | { type: "step_started"; stepId: string; attempt: number; idempotencyKey: string }
  | { type: "step_finished"; stepId: string; attempt: number; status: StepStatus;
      permission?: StepAttempt["permission"]; error?: string; outputSummary?: string; latencyMs: number }
  | { type: "cancel_requested"; by: "owner" | "signal" | "budget" }
  | { type: "task_resumed"; by: "owner"; autonomyLevel: number }
  | { type: "recovered"; action: "paused" | "blocked"; stepId?: string };

export type StoredEvent = TaskEvent & { seq: number; ts: string; taskId: string };

/** Pure; throws InvalidTransitionError for any pair not in the §1 table. */
export declare function transition(from: TaskStatus, to: TaskStatus): void;
/** Pure reducer: events → record. */
export declare function reduce(events: StoredEvent[]): TaskRecord;
```

```ts
// src/tasks/store.ts (proposal)
export interface TaskStore {
  /** Acquire the single-writer lock (O_EXCL). Throws if held. */
  open(): Promise<void>;
  close(): Promise<void>;
  append(taskId: string, event: TaskEvent): Promise<StoredEvent>; // append + fsync, then snapshot
  load(taskId: string): Promise<TaskRecord>;                      // snapshot, or rebuild from events
  list(): Promise<Array<Pick<TaskRecord, "id" | "status" | "goal" | "updatedAt">>>;
}
```

```ts
// src/tasks/engine.ts (proposal)
import type { ToolOrchestrator } from "../tools/orchestrator.js"; // interface only
import type { VantaRuntime } from "../core/runtime.js";
import type { ToolRegistry } from "../tools/registry.js";       // read idempotent/risk for checkpoints only

export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void>; }

export interface TaskEngineOptions {
  store: TaskStore;
  orchestrator: ToolOrchestrator;   // the ONLY path to tools (→ PermissionEngine)
  runtime: VantaRuntime;            // model steps, toolsEnabled: false
  registry: ToolRegistry;           // metadata lookup; never used to authorize
  clock?: Clock;
  logger?: Logger;
  autonomyLevel: number;            // recorded in audit events only; policy lives in PermissionEngine
}

export interface TaskEngine {
  open(): Promise<RecoveryReport>;  // lock + recovery; NEVER auto-resumes
  create(spec: { goal: string; steps: StepSpec[]; budget?: TaskBudgetV2 }): Promise<TaskRecord>;
  start(taskId: string): Promise<TaskRecord>;   // runs until terminal / AWAITING_APPROVAL / PAUSED / BLOCKED
  resume(taskId: string): Promise<TaskRecord>;  // PAUSED | AWAITING_APPROVAL only; permission re-evaluated
  pause(taskId: string): Promise<void>;         // effective at the next step boundary
  cancel(taskId: string): Promise<void>;        // event first, then abort
  fail(taskId: string, reason: string): Promise<TaskRecord>; // BLOCKED → FAILED (owner)
  get(taskId: string): Promise<TaskRecord>;
  list(): ReturnType<TaskStore["list"]>;
}

export interface RecoveryReport {
  paused: string[];
  blocked: Array<{ taskId: string; stepId: string }>;
  unreadable: string[];
}
```

Example task file (proposal):

```json
{
  "goal": "Compare UTC and Tokyo time",
  "steps": [
    { "kind": "tool", "id": "utc", "toolName": "get_time", "args": { "timezone": "UTC" } },
    { "kind": "tool", "id": "tokyo", "toolName": "get_time", "args": { "timezone": "Asia/Tokyo" } },
    { "kind": "model", "id": "summary", "prompt": "Summarize the time difference between the two results." }
  ],
  "budget": { "maxToolCalls": 4, "maxDurationMs": 120000 }
}
```

---

## Risks and trade-offs

- **Explicit plans limit usefulness.** The engine runs only what the owner wrote. This is deliberate: autonomy arrives in Phase 4, on top of a proven engine.
- **Unknown outcomes need a human.** BLOCKED tasks with non-idempotent steps cannot progress without IDEA-009; in Phase 2 they can only be failed or cancelled. This is safe, but may feel inflexible.
- **Resume-after-config-change as the approval path.** It reuses the existing policy without inventing a mechanism. However, it raises autonomy for the whole process, not just one step. IDEA-008 addresses this later.
- **fsync per event costs latency** on SD cards (milliseconds per write), which is acceptable for low step counts. The lockfile can go stale after a hard crash; the Phase 2 remedy is manual.
- **A mis-set `idempotent` flag** could allow a re-run of a side-effecting tool. Mitigations: the flag defaults to false, re-runs require risk 0 as well, and the flag is local config only.
- **Interface additions** (`signal`, `idempotent`, budget fields) touch Phase 1 modules. They are small and backward compatible, but they are production changes requiring review at implementation time.

---

## Open questions for Matthew

1. **Roadmap numbering (§0):** option (a) swap, (b) mark the old Phase 2 as met in Phase 1 and retitle (recommended), or (c) call this Phase 3?
2. **Approval path:** is "change config and call `resume`, with permission re-evaluated and audited" acceptable as the only Phase 2 way past AWAITING_APPROVAL, with IDEA-008 later?
3. **Model steps in REQUIRED scope:** keep the minimal `model` step (tools disabled, auto-appended prior results), or limit Phase 2 to tool steps only?
4. **Defaults:** per-step `maxAttempts` 2 (cap 3), task `maxAttemptsTotal` 10 (cap 20), `maxToolCalls` 10 (cap 20), `maxSteps` 10 (cap 20), `maxDurationMs` 10 min (cap 60), backoff 1s/2s/4s capped at 8s. OK?
5. **Cancel with an in-flight non-idempotent step:** `CANCELLED` + `unresolvedOutcome` flag (proposed), or `BLOCKED`?
6. **Idempotency:** require an explicit local `idempotent: true` even for risk-0 tools (proposed, conservative), or treat all risk-0 tools as idempotent?
7. **Task input and storage:** task definitions as JSON files via the CLI; data under `VANTA_DATA_DIR/tasks`; no retention policy until IDEA-012. OK?
8. **Interface additions** to Phase 1 modules (`ToolInvocationRequest.signal`, `ToolDefinition.idempotent`, budget fields): approved as part of Phase 2 scope?

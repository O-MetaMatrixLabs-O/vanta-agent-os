# ADR-014: Phase 2 (Task Engine), smallest viable bounded multi-step task execution

- **Date:** 2026-10-07
- **Status:** **Accepted 2026-10-07** by the owner (Matthew Marinelli), with the binding decisions below. Implemented on branch `phase-2-task-engine`. (It was Proposed in PR #2 and planning-only until this approval.)
- **Author:** prepared for Matthew Marinelli (MetaMatrix Labs LLC)
- **Builds on:** ADR-004 (MCP boundary), ADR-005 (Permission Engine owns authorization), ADR-006 (phase discipline), ADR-011 (bounded tool round), ADR-012 rev. 2026-10-07 (risk ≠ autonomy; pipeline ordering)

## Owner decisions (2026-10-07), binding

These decisions supersede any conflicting text further down. The affected sections have been edited to match.

| # | Decision |
|---|---|
| D1 | **Roadmap:** the completed Tool System work counts as part of the completed **Phase 1 foundation**. The **Task Engine is Phase 2**. The old Phase 3 (Task Engine) merges into the new Phase 2, and the number 3 is retired. Phases 4–10 keep their numbers. |
| D2 | **Approval:** raising global autonomy is **not** an approval mechanism. At autonomy 0, a tool step stops the task in `AWAITING_APPROVAL` and no tool executes. `task resume` continues only if the **current** policy, re-evaluated, permits the pending step. Otherwise the task stays `AWAITING_APPROVAL` and nothing executes. Changing autonomy is a deliberate configuration or testing action, not per-step approval. There is no interactive per-step approval; that is IDEA-008, PROPOSED. |
| D3 | **Model steps:** a model step is exactly **one** bounded model invocation through the existing runtime/`ModelProvider`, with **tools disabled**. Its output may be consumed by later predefined steps through a minimal reference. It can never generate or modify the step list. There is no model planning, dynamic or recursive task creation, or autonomous loop. |
| D4 | **Limits:** defaults are **2 attempts per step, 10 attempts per task, 10 tool calls per task, and a 10-minute wall clock**. They are configurable via env/config within hard bounds, not hard-coded. The Task Engine enforces every limit and each one has a test. |
| D5 | **Interrupted side effects:** if cancellation, a timeout, process interruption, or any other failure hits a tool after its durable dispatch boundary (`step_dispatched`) and the outcome cannot be established, **regardless of the tool's idempotency classification** *(Amended by A4, 2026-10-07)*, the task becomes **`BLOCKED`** and the step records `outcomeUnknown: true`. It is never reported as success, never retried, and never re-executed after recovery. A human must resolve it (the mechanism is deferred to IDEA-009). **`CANCELLED` means stopped cleanly with no unresolved external outcome.** |
| D6 | **Idempotency:** requires an explicit declaration and is **never inferred from risk**. Risk describes consequence; idempotency describes the semantics of repeating an operation. Default: `false`. *(Amended by A4, 2026-10-07)*: idempotency is **not** an authorization mechanism and never permits replay or recovery of an operation whose outcome is unknown after dispatch. |
| D7 | **Storage:** JSON task definition files; task data under `VANTA_DATA_DIR/tasks`. Retention, archival, and cleanup are deferred (IDEA-012). |
| D8 | **Types:** additive changes to Phase 1 types are approved, provided permission and autonomy behavior is unchanged and existing Phase 1 tests keep their meaning. |
| D9 | **Boundary:** the REQUIRED and DEFERRED lists in §8 are binding. |
| D10 | **Testing:** the matrix is expanded for model steps, the cancellation and idempotency semantics, and one test per limit (§9). |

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

**Resolved (D1):** the Tool System criteria are recorded as met within Phase 1, and the Task Engine is Phase 2. The old Phase 3 number is retired; Phases 4–10 are unchanged. Mapping: old 1 + old 2 → new 1; old 3 → new 2; old 4–10 → unchanged (4–10). ROADMAP.md and DECISIONS.md record the mapping.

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
| needs owner attention | `BLOCKED` | A step's outcome is unknown and it must not be re-run automatically (D5) |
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
| EXECUTING | PAUSED | `pause(taskId)` (applied at the next step boundary), or crash recovery when the in-flight step was **not dispatched** (known not sent) *(Amended by A4, 2026-10-07)* |
| EXECUTING | BLOCKED | a dispatched tool step's outcome is unknown, regardless of idempotency: cancel, timeout, budget abort, or transport failure after dispatch, or crash recovery with `step_dispatched` (D5) *(Amended by A4, 2026-10-07)* |
| EXECUTING | CANCELLED | `cancel(taskId)` (cooperative abort) |
| PAUSED | EXECUTING | explicit `resume(taskId)` |
| PAUSED | CANCELLED | `cancel(taskId)` |
| AWAITING_APPROVAL | EXECUTING | explicit `resume(taskId)` **only if the current policy, re-evaluated, permits the pending step**. Otherwise the task stays AWAITING_APPROVAL with no state change and no execution (D2, §7) |
| AWAITING_APPROVAL | CANCELLED | `cancel(taskId)` |

### Forbidden transitions (enforced by a pure `transition()` function; any other pair throws)

- Any transition **out of** `COMPLETED`, `FAILED`, or `CANCELLED`.
- `CREATED → COMPLETED / FAILED / PAUSED / AWAITING_APPROVAL / BLOCKED`: a task must start executing first.
- `AWAITING_APPROVAL → COMPLETED`, or `PAUSED → COMPLETED`: completion only happens from `EXECUTING`.
- **Any transition out of `BLOCKED`.** BLOCKED has no exits in Phase 2. Human resolution is required, and the mechanism is deferred to IDEA-009. Cancelling a BLOCKED task is refused, because `CANCELLED` must mean "no unresolved external outcome" (D5).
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
    EXECUTING --> BLOCKED: outcome unknown after dispatch (any idempotency; A4)
    EXECUTING --> CANCELLED: cancel (clean, no unknown outcome)
    PAUSED --> EXECUTING: resume
    PAUSED --> CANCELLED: cancel
    AWAITING_APPROVAL --> EXECUTING: resume (only if current policy permits)
    AWAITING_APPROVAL --> CANCELLED: cancel
    BLOCKED --> BLOCKED: no exits in Phase 2 (IDEA-009)
    COMPLETED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
```

### Step statuses (REQUIRED FOR PHASE 2)

`PENDING → RUNNING → SUCCEEDED | FAILED | AWAITING_APPROVAL | OUTCOME_UNKNOWN | CANCELLED` (plus `INTERRUPTED` for an attempt found open at recovery **without** `step_dispatched`, which goes back to PENDING) *(Amended by A4, 2026-10-07)*.

- `RUNNING` means an **intent record** has been durably written for the current attempt.
- A retry moves a step from `FAILED` (retryable) back to `RUNNING` with `attempt + 1`. A retry never happens from `OUTCOME_UNKNOWN`, regardless of idempotency *(Amended by A4, 2026-10-07)*.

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
  - `model` (REQUIRED, D3): `{ kind: "model", id, prompt }`. It is exactly **one** `VantaRuntime.runTurn(prompt, { toolsEnabled: false })` call. The engine appends a bounded, JSON-serialized list of the **previous successful steps' outputs**, labelled as data rather than instructions. The output is stored as the step's output text. The model cannot alter the step list: steps are immutable after creation and the engine never parses model output as steps.
  - **Minimal output reference (REQUIRED, D3):** a *top-level* tool argument value may be exactly `{ "$fromStep": "<earlierStepId>" }`. Before invocation it is replaced with that step's output string, truncated to `outputMaxChars` (default 4000). References must point to an **earlier** step; this is checked at creation, and the referenced step must have SUCCEEDED. Substitution is deterministic and whole-value only, with no expressions or nesting. The resolved arguments still go through permission and then validation.
  - General templating (`{{steps.s1.output.path}}`) remains PROPOSED (IDEA-011).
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
| Tool `tool_error` reported by the tool (MCP `isError`, `failureKind: "tool_reported"`) | **No** | step FAILED. A per-tool `retryableErrors` flag is PROPOSED |
| Tool `timeout`, or `tool_error` caused by an executor exception or transport failure (`failureKind: "exception"`) | **Only if not dispatched** (known not sent) | not dispatched → retry within limits; dispatched → step OUTCOME_UNKNOWN, task **BLOCKED** (D5), regardless of idempotency *(Amended by A4, 2026-10-07)* |
| Tool `cancelled` (caller abort) | n/a | not dispatched → CANCELLED; dispatched with no established result → OUTCOME_UNKNOWN → **BLOCKED**, regardless of idempotency *(Amended by A4, 2026-10-07)* |
| `skipped` (cap) | n/a | cannot occur; tool steps are single calls |
| Model `ModelError`: `UNAVAILABLE`, `TIMEOUT`, `HTTP_ERROR` with status ≥ 500 | **Yes** (model calls have no side effects) | retry with backoff |
| Model `MODEL_NOT_FOUND`, `UNSUPPORTED`, `INVALID_RESPONSE`, `CONTEXT_OVERFLOW`, other `HTTP_ERROR` | **No** | step FAILED |
| Abort or cancel | n/a | §5 |

Rationale: a tool timeout or transport break means the tool **may have run**. Retrying could duplicate a side effect. *(Amended by A4, 2026-10-07)*: this applies to every dispatched tool; an idempotency declaration does not establish the outcome and does not authorize replay. Phase 1 only has `get_time` (idempotent), but the rule must be right before write tools exist.

### Limits and backoff (REQUIRED FOR PHASE 2; D4)

All limits come from config/env, are clamped to hard bounds, and are **snapshotted into the task record at creation**, so changing env mid-task cannot raise them:

| Limit | Env | Default | Hard bound |
|---|---|---|---|
| Attempts per step | `VANTA_TASK_MAX_ATTEMPTS_PER_STEP` | 2 | 1–5 |
| Attempts per task | `VANTA_TASK_MAX_ATTEMPTS` | 10 | 1–50 |
| Tool calls per task | `VANTA_TASK_MAX_TOOL_CALLS` | 10 | 0–50 |
| Wall clock (active execution) | `VANTA_TASK_MAX_DURATION_MS` | 600000 (10 min) | 1000–3600000 |
| Declared steps | `VANTA_TASK_MAX_STEPS` | 20 | 1–50 |

- What counts: an *attempt* is an authorized or executed step attempt. Authorization checks that end in `approval_required` are audited but **not counted**, so resuming at autonomy 0 cannot exhaust a task. A *tool call* is a tool-step attempt the Permission Engine allowed.
- Backoff: exponential, `1s × 2^(attempt-1)`, capped at **8s**, without jitter, using an injected `Clock` so tests are instant. Backoff sleeps are abortable by cancel.

### Budget outcomes (REQUIRED FOR PHASE 2)

- Too many declared steps → rejected at creation.
- Per-step attempts exhausted → task FAILED (`retries_exhausted`).
- Task attempts or tool calls exhausted → task FAILED (`budget_exceeded`).
- Wall clock: active time is summed across runs and persisted. The limit is checked before each attempt, and a timer aborts the in-flight attempt. If the in-flight tool step was dispatched, the task becomes BLOCKED (D5), regardless of idempotency *(Amended by A4, 2026-10-07)*; otherwise it becomes FAILED (`budget_exceeded`).

Budget counters are persisted, so a restart does not reset them. **No loops:** the engine walks a finite list. Total work is bounded by `steps × maxAttempts` and by the budgets, whichever is smaller.

---

## 5. Cancellation

### Cooperative cancellation (REQUIRED FOR PHASE 2)

- `cancel(taskId)` first **writes a `cancel_requested` event**, then aborts the task's `AbortController`.
- The signal is threaded through **engine → orchestrator → executor → MCP SDK request** and **engine → runtime → ModelProvider fetch**:
  - Model path: `VantaRuntime.runTurn` already accepts `signal` and passes it to the `OllamaProvider` fetch (existing code).
  - MCP path: `SdkMcpGateway.callTool` already passes `signal` into SDK `RequestOptions`. The v1 SDK then sends `notifications/cancelled` to the server where supported (existing code).
  - **Interface addition (implemented):** `ToolInvocationRequest.signal?: AbortSignal`. The orchestrator must link the caller's signal to its internal timeout `AbortController`. Today it only aborts on its own timeout.
- The engine writes the outcome **after** the abort settles:
  - Abort before the executor was invoked (e.g. during backoff or a model step): step CANCELLED, task CANCELLED.
  - Abort while a tool was in flight:
    - The call was **not dispatched**: step CANCELLED, task CANCELLED.
    - The call was **dispatched** and no result is established, **regardless of idempotency**: step **OUTCOME_UNKNOWN** (`outcomeUnknown: true`), never recorded as success. Task → **BLOCKED** (D5). CANCELLED is reserved for clean stops. *(Amended by A4, 2026-10-07)*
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

- `ToolDefinition` gains `idempotent?: boolean`. MCP tools get it from local config (`McpServerConfig.toolIdempotent`). The default is **false**, and it is **never inferred from risk** (D6). For example, the in-repo `get_time` is configured `idempotent: true`, while a risk-0 tool without the flag is non-idempotent.
- ~~A step may be retried or re-run automatically only if it is explicitly idempotent.~~ *(Amended by A4, 2026-10-07)*: a tool step may be retried automatically only after a **known** outcome that policy treats as retryable (e.g. known not sent). An unknown outcome after dispatch is never retried or re-run, regardless of idempotency.
- Model steps are idempotent by explicit definition: one side-effect-free model call with tools disabled. This is a declared property of the step kind, not an inference from risk.
- Each attempt has an idempotency key, `<taskId>:<stepId>:<attempt>`. Phase 2 **records** it in events and logs. Passing it to MCP servers (e.g. via request `_meta`) for server-side dedupe is PROPOSED.

### Recovery on startup (REQUIRED FOR PHASE 2)

`TaskEngine.open()` acquires the lock and scans `tasks/*`. For each non-terminal task:

| Found state | Last step | Recovery action |
|---|---|---|
| `EXECUTING` | Intent with no result, **no `step_dispatched`** (incl. model steps) | Record that attempt as `INTERRUPTED`, reset the step to PENDING, task → **PAUSED** (`recovered_after_crash`) *(Amended by A4, 2026-10-07)* |
| `EXECUTING` | Intent with no result, **`step_dispatched` recorded**, any idempotency | Step **OUTCOME_UNKNOWN**, task → **BLOCKED** (`needs_owner_attention`). **Never re-run automatically.** *(Amended by A4, 2026-10-07)* |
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
- **No approval mechanism exists in Phase 2 (D2).** `resume(taskId)` re-evaluates the pending step under the **current** policy. If the step is still not permitted, the task stays AWAITING_APPROVAL: no transition, nothing executes, and only an audit event is written. Running under a different autonomy level is a deliberate configuration or testing choice that applies to the whole process. It is **not** a per-step approval and must not be described as one.
- An interactive per-call approval channel remains **IDEA-005**. **Task-level approval resume**, which binds an approval to a specific pending step and an args hash, is PROPOSED as **IDEA-008**.
- An optional creation-time **preflight** (show the would-be decision for each step, informational only, never cached) is PROPOSED.

---

## 8. Scope control

### REQUIRED FOR PHASE 2
1. `src/tasks/types.ts`: task and step records, events, `transition()` table (pure).
2. `src/tasks/store.ts`: `FileTaskStore` (append-only JSONL with fsync, atomic snapshot, reducer, torn-tail tolerance, single-writer lockfile).
3. `src/tasks/engine.ts`: `TaskEngine` with `create`, `start`, `resume`, `pause`, `cancel`, `get`, `list`, and `open` (recovery). BLOCKED has no exits (D5). Sequential execution of `tool` and `model` steps; retry, backoff, and budgets; cancellation; checkpoints.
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
| T7 | Recovery: EXECUTING + open intent, not dispatched | attempt INTERRUPTED; task PAUSED; **no automatic execution on open** *(Amended by A4, 2026-10-07)*: a dispatched idempotent step → BLOCKED (see A4 tests) |
| T8 | Recovery: EXECUTING + open intent, non-idempotent step | step OUTCOME_UNKNOWN; task BLOCKED; executor spy **0 calls** after open and after `resume` (resume rejected) |
| T9 | Retry limit | transient model `UNAVAILABLE` ×3 with `maxAttempts=2` → 2 attempts, then FAILED; backoff via fake clock |
| T10 | Non-retryable classes | `denied`, `invalid_arguments`, `tool_error`, `MODEL_NOT_FOUND` → exactly 1 attempt, task FAILED |
| T11 | Timeout after dispatch on idempotent vs non-idempotent tool | **both** → OUTCOME_UNKNOWN, BLOCKED, no retry *(Amended by A4, 2026-10-07)* |
| T12 | Budgets | `maxToolCalls`, `maxAttemptsTotal`, `maxDurationMs` (fake clock) each stop the task → FAILED `budget_exceeded`; counters survive restart |
| T13 | Cancellation propagation | the abort reaches the mock model fetch's signal and the MCP executor's signal (fixture `slow` tool sees `signal.aborted`); task CANCELLED; `cancel_requested` written before the abort |
| T14 | Cancel during in-flight non-idempotent step | step OUTCOME_UNKNOWN with `outcomeUnknown: true` (never SUCCEEDED); task **BLOCKED** (D5) |
| T15 | Autonomy 0 | first tool step → task AWAITING_APPROVAL, persisted; executor spy **0 calls**; later steps not started |
| T16 | Permission re-check on resume | AWAITING_APPROVAL; resume at autonomy 0 → AWAITING_APPROVAL again (0 calls); resume with an engine built at autonomy 1 → step executes once |
| T17 | No duplicate execution | crash/restart and resume sequences never call the executor twice for the same successful step (spy per idempotency key) |
| T18 | Multi-step happy path (autonomy 1, explicit) | `get_time(UTC)` → `get_time(Asia/Tokyo)` → model step sees both outputs → COMPLETED |
| T19 | Architecture | `src/tasks/**` imports no `mcp/**`, `model/providers/**`, or `tools/permissions` runtime values; it never constructs a `PermissionDecision` |
| T20 | Pause | pause during step k → step k completes and step k+1 does not start; resume continues from k+1 |

Expanded after D10:

| # | Case | Expected |
|---|---|---|
| T21 | Model step makes exactly one model call with tools disabled | one `generate` call; request has no `tools` |
| T22 | Model output tries to add or alter steps | step list unchanged; output stored as text only |
| T23 | Model output consumed by a later tool step via `$fromStep` | resolved string reaches the tool arguments |
| T24 | Model failure classification | `UNAVAILABLE` retried within limits; `MODEL_NOT_FOUND` not retried |
| T25 | Cancel between steps, or before dispatch | task CANCELLED, no `outcomeUnknown` *(Amended by A4, 2026-10-07)*: cancel after dispatch of an idempotent tool → BLOCKED |
| T26 | Idempotency is not inferred from risk 0 | a risk-0 tool without `idempotent: true` that times out → BLOCKED, no retry |
| T27 | `$fromStep` referencing a later or unknown step | rejected at creation |
| T28 | Cancel on a BLOCKED task | refused; task stays BLOCKED |
| T29 | Limits come from config and are clamped | env values parsed, clamped to hard bounds, snapshotted at creation |

CI never runs open-ended execution; all budgets in tests are tiny. The implemented test names are mapped in TESTING.md.

---

## Module layout and interfaces (as proposed; the implementation in `src/tasks/` is authoritative where it differs)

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
  outcomeUnknown?: boolean;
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
- **Unknown outcomes need a human.** BLOCKED tasks (any dispatched step with an unknown outcome, *(Amended by A4, 2026-10-07)*) cannot progress without IDEA-009; in Phase 2 they can only be failed or cancelled. This is safe, but may feel inflexible.
- **Resume-after-config-change as the approval path.** It reuses the existing policy without inventing a mechanism. However, it raises autonomy for the whole process, not just one step. IDEA-008 addresses this later.
- **fsync per event costs latency** on SD cards (milliseconds per write), which is acceptable for low step counts. The lockfile can go stale after a hard crash; the Phase 2 remedy is manual.
- **A mis-set `idempotent` flag** ~~could allow a re-run of a side-effecting tool~~. *(Amended by A4, 2026-10-07)*: the flag no longer enables any re-run after dispatch, so this risk is removed by design (once the runtime conforms). Note: the original "re-runs require risk 0 as well" mitigation was never implemented.
- **Interface additions** (`signal`, `idempotent`, budget fields) touch Phase 1 modules. They are small and backward compatible, but they are production changes requiring review at implementation time.

---

## Open questions: resolved by owner decisions D1–D10 (2026-10-07)

Q1 → D1. Q2 → D2 (resume only if the current policy permits; autonomy changes are not approvals). Q3 → D3. Q4 → D4. Q5 → D5 (BLOCKED, not CANCELLED). Q6 → D6 (explicit only). Q7 → D7. Q8 → D8.

---

## Addendum (2026-10-07): pause, stale-lock recovery, and the meaning of `outcomeUnknown`

These are owner-requested changes from the review of PR #3. They are additive: D1–D10 and ADR-012 are unchanged.

### A1. `outcomeUnknown` definition (normative)

> `outcomeUnknown: true` means "The system cannot establish whether an external side effect occurred."

Each tool attempt has an explicit **dispatch point**: the moment just before the external request is sent.

- The orchestrator calls the request's `onDispatch` hook there. For the MCP gateway (`reportsDispatch = true`), that is after its pre-send checks (server connected, not already aborted) and immediately before `client.callTool`. For executors that do not report dispatch, the orchestrator conservatively marks the call dispatched right before `execute()`.
- The engine writes a durable `step_dispatched` event inside that hook. If the write fails, the hook throws and the request is **not sent**.

**'Sent' checkpoint invariant (normative):**
- The 'sent' checkpoint must be durably persisted before the external request is initiated.
- If that checkpoint cannot be durably persisted, the external request MUST NOT be sent.

Implementation:
- The engine's `onDispatch` hook synchronously appends `step_dispatched` to `events.jsonl` (`writeSync` + `fsyncSync`), then writes the snapshot.
- Only after the hook returns does the orchestrator mark the call dispatched, and only then does the gateway call `client.callTool` (for non-reporting executors, `execute()`).
- Any exception in the hook (append, fsync, or snapshot) propagates before the request is initiated. The result is a known "not dispatched" failure, verified by OU-9.
- If the fsynced event is written but the snapshot write then fails, the request is still not sent. Recovery sees `step_dispatched` and treats the step conservatively as dispatched (BLOCKED, regardless of idempotency *(Amended by A4, 2026-10-07)*). That may over-block but never under-reports.

Outcome rules:

| Situation | Dispatched? | Classification |
|---|---|---|
| unknown tool, denied, unclassified, risk > autonomy | no | known → FAILED (not retried) |
| approval_required (autonomy 0) | no | known → AWAITING_APPROVAL |
| invalid_arguments (schema checked before execution) | no | known → FAILED |
| no executor / MCP server not connected / dispatch checkpoint failed / aborted before send | no | known, nothing sent → retry within limits, then FAILED |
| cancel or pause before dispatch | no | known → CANCELLED (pause never aborts) |
| MCP `isError` response | yes, and a response arrived | known tool failure → FAILED, not retried (see A1 note) |
| success | yes | SUCCEEDED |
| timeout after dispatch | yes | **unknown → BLOCKED**, regardless of idempotency (A4) |
| cancel or abort (incl. wall-clock budget) after dispatch | yes | **unknown → BLOCKED**, regardless of idempotency (A4) |
| transport drop or exception after dispatch with no response | yes | **unknown → BLOCKED**, regardless of idempotency (A4) |
| crash: intent recorded, no `step_dispatched` | no | recovery → step PENDING (attempt not counted), task PAUSED; resume re-checks permission and runs it |
| crash: `step_dispatched` recorded, no result | yes | **BLOCKED + outcomeUnknown**, never re-executed, regardless of idempotency (A4) |
| older logs: intent without the `dispatched` field | treated as yes | conservative |

**Note on `isError`:** the server answered and reported failure, so from the system's view the outcome is established. Phase 2 treats it as a known failure. It is not retried, because the server's own failure could still have had partial side effects, and retrying a non-idempotent tool would be unsafe. Its status is "FAILED with the tool's message", not "unknown". If a tool's error can mean a partial effect, that is the tool's contract to state; making this per-tool configurable is PROPOSED (IDEA-014).

### Owner-approved judgment calls (2026-10-07)

Matthew approved:
- MCP `isError` replies stay **known failures** (IDEA-014 remains PROPOSED).
- Failures before the 'sent' checkpoint (nothing sent) **may be retried** within limits.
- Old, empty or malformed lock formats are **refused, not migrated**.
- **AWAITING_APPROVAL cannot be paused.**
- **No CREATED pause** in Phase 2 (out of scope).

### A2. Pause (`task pause <id>`)

Pause is **cooperative**: it takes effect at a step boundary after the current step's result has been recorded. It **never aborts an in-flight step**, so it can never create an unknown outcome.

| Task state when `task pause` runs | Behavior | CLI exit |
|---|---|---|
| EXECUTING in this process | in-memory flag; applied at the next boundary | 0 |
| EXECUTING, lock held by a live (or unverifiable) owner in another process | writes `tasks/<id>/control/pause-request` (atomic file write; **does not touch `events.jsonl`**, preserving single-writer). The owner checks it at each step boundary (and between retry attempts), records `pause_request_consumed` and `PAUSED (paused_by_request)`, then deletes the request | 0 ("requested") |
| EXECUTING, no lock or a provably stale lock (owner crashed) | takes the lock (reclaiming if stale) and runs crash recovery directly: → PAUSED, or → BLOCKED if a dispatched step's outcome is unknown (any idempotency, A4) | 0 (PAUSED) / 4 (BLOCKED) |
| PAUSED | no-op | 0 |
| CREATED | rejected: not started (use `task run`/`resume`, or `cancel` in the API) | 6 |
| AWAITING_APPROVAL | rejected: nothing is executing, and the task is already stopped awaiting a policy that permits the step. Pausing would add a second waiting state with no benefit | 6 |
| BLOCKED / COMPLETED / FAILED / CANCELLED | rejected | 6 |

Other details:
- A pause request that is never consumed (the run finished first) is cleared at the start of the next run, and the CLI says only that the pause was *requested*.
- Resume from PAUSED uses `task resume`, which re-checks permission on every attempt.
- **Deferred:** true mid-operation interruption, i.e. pausing *inside* a long tool call (IDEA-013). Ctrl-C/SIGTERM in the running process is **cancel**, not pause, with the D5 semantics.

### A3. Lock and stale-lock recovery

`tasks/<id>/lock` is created with `O_EXCL` and contains `{ ownerId (random UUID), pid, hostname, startTime, createdAt }`. On Linux, `startTime` is field 22 of `/proc/<pid>/stat`, or `null` where that is unavailable.

An existing lock is **stale only if** it parses, its hostname equals ours, and either:
- `kill(pid, 0)` gives **ESRCH** (the process is gone), or
- the pid is alive but both start times are known and **differ** (PID reuse).

Every other case is treated as **active** and refused with a message naming the lock path and the manual recovery step: a different host, EPERM or any other unknown liveness, a live pid whose start time is unknown, or unreadable/legacy/partially written content. **Age never makes a lock stale.**

Reclaim procedure:
1. Atomically rename the stale lock aside.
2. Verify the moved file's `ownerId` is the one judged stale. If not, another process won the race: put the file back with `link()`, which cannot overwrite, and refuse.
3. Create a fresh lock with `O_EXCL`.

The takeover is recorded as a `lock_reclaimed` event and a warning log. Locks are released only if the `ownerId` still matches: in `finally` after every operation, on process `exit`, and on SIGINT/SIGTERM (which cancel cooperatively, then exit normally).

**Platform notes:**
- **Linux (Pi 5):** full support.
- **Android/Termux:** `/proc/<self>/stat` is normally readable. If `/proc/<pid>/stat` of another process is restricted, its start time is `null`: a dead pid (ESRCH) is still reclaimed, while a live pid is refused (PID reuse cannot be proven).
- **macOS and other systems without `/proc`:** `startTime` is always `null`, so only ESRCH reclaims. A live pid, even a reused one, is refused. This is the safe failure direction.
- **Manual recovery** when refused: confirm no process is using the task, delete the lock file, then run `task resume`.
- Network filesystems shared between hosts are out of scope (the different-host check refuses); see IDEA-015.

---

## Addendum A4 (2026-10-07, owner-approved): O-1, unknown outcome is BLOCKED regardless of idempotency

**Owner decision (verbatim):**

> "Once a durable dispatch boundary has been crossed and the external outcome cannot be established, the task enters BLOCKED regardless of tool idempotency. Idempotency does not authorize replay or recovery."

**Normative rules:**
1. Idempotency describes the semantics of repeating an operation.
2. Idempotency is **not** an authorization mechanism.
3. The durable 'sent' boundary (`step_dispatched`, A1) means the external operation **may already have occurred**.
4. If the outcome cannot be established safely, the task **must** enter BLOCKED (`outcomeUnknown: true`).
5. This holds **regardless of the idempotency classification**.
6. A BLOCKED unknown outcome **must not be automatically replayed**.
7. Any future recovery mechanism (e.g. IDEA-009) requires **separate architectural approval**.

**Outcome table (tool steps):**

| Outcome | Behavior |
|---|---|
| Known failure | may retry per existing policy: not dispatched → retry within limits. `invalid_arguments`, denials, and MCP `isError` stay non-retryable (A1) |
| Known success | continue |
| Unknown outcome after dispatch: crash, timeout, transport drop or exception, cancel or budget abort | **BLOCKED**. `idempotent: true` does not permit replay |

**Scope:**
- Model steps never cross a dispatch boundary: they have no `step_dispatched` and run with tools disabled and no external side effect.
- Their recovery and retry behavior (D6 "idempotent by step kind") is unchanged.
- What D6 still governs: the declaration remains explicit, defaults to false, and is never inferred from risk. It is kept as descriptive metadata only, e.g. for future server-side dedupe or IDEA-009.

**Superseded wording:** every passage marked *"Amended by A4"* above (D5, D6, §1 transitions and step statuses, §4 classification, budgets, §5, §6 idempotency and recovery, §9 T7/T11/T25, risks, A1 table, A2 table) is superseded where it conflicts with this addendum.

**Implementation status: does NOT yet conform.** Verified on `main` @ `4950b36`:
- `src/tasks/engine.ts:276-278`: crash recovery of a dispatched, idempotent intent records `step_finished PENDING` ("interrupted; recovered (idempotent)") and sets the task to **PAUSED**, so `task resume` re-runs the step.
- `src/tasks/engine.ts:527-528`: `classifyTool` classes a timeout or exception after dispatch of an idempotent tool as **`retry`**.
- `src/tasks/engine.ts:518-519`: a `cancelled` result after dispatch of an idempotent tool is classed `cancelled` (task CANCELLED) instead of unknown → BLOCKED.

Matching tests encode the old behavior and will need updating in that change: T7, T11, T25, and the idempotent rows of the A1 outcome tests.

Today only the in-repo `get_time` tool is declared idempotent, so the practical exposure is small.

**The conforming runtime change is NOT authorized by this amendment.** It will be a separate, owner-gated change with its own tests. Until then, this document is normative and the code is a known, documented deviation.


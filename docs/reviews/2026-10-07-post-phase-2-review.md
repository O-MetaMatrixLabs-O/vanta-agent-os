# Post-Phase-2 architecture review (2026-10-07)

- **Scope:** `main` at `f0530db` (the PR #3 merge). Review only; no code changed.
- **Baseline:** `npm test` 118 passed, 2 skipped (live Ollama); `npm run typecheck` green; `npm audit` 0 vulnerabilities; `madge --circular` over `src/` (27 files): **no cycles**.
- **Method:** read `src/**`, `tests/**`, and the docs; scratch reproductions in `/tmp` (not committed).

## Health: **B+ (sound, with one corrective defect)**

- The boundaries the owner cares about hold in code:
  - The Permission Engine (`tools/permissions.ts`) is pure and imports only `core/types`.
  - Every execution path goes through `DefaultToolOrchestrator.invoke`, which re-evaluates permission on every call.
  - `tasks/` cannot import MCP or providers and cannot construct decisions (architecture tests).
  - Risk and idempotency come only from local config.
- The Task Engine did not weaken any Phase 1 guarantee. At autonomy 0 it executes nothing, and it never caches decisions.
- **One real defect:** a crash that leaves a torn final line makes the task's event log unreadable after the next append. This is reproduced below. It fails closed (nothing executes), but it turns a recoverable crash into a task that needs manual repair.
- The remaining findings are seams to set up before longer, more autonomous runs. The most important is the model-output → tool-argument path via `$fromStep`.

## 1. Architecture as built

| Component | Where | Notes |
|---|---|---|
| Model abstraction | `model/types.ts` (`ModelProvider`, `ModelError`), `model/providers/ollama.ts` | Only `cli.ts`/`index.ts` import Ollama (test-enforced). |
| Runtime (single turn) | `core/runtime.ts` `VantaRuntime.runTurn` | ≤2 model calls, ≤3 tools; `toolsEnabled:false` → exactly one call. |
| Permission Engine | `tools/permissions.ts` `PolicyPermissionEngine.evaluate` | Stateless and pure, so there is nothing to cache or poison. |
| Orchestrator | `tools/orchestrator.ts` `invoke` / `authorize` | `authorize` calls the same `evaluate`; `invoke` always re-evaluates. Dispatch hook = a generic callback (`onDispatch`), not coupled to the store. |
| MCP gateway | `mcp/client.ts` `SdkMcpGateway` | Risk from `toolRisk` (unlisted → 4 + unclassified → denied); idempotency from `toolIdempotent` only; server annotations stored but never consulted. Tools snapshotted once at startup (no `listChanged` handling, which is the safer default). |
| Registry | `tools/registry.ts` | Duplicate names throw `DuplicateToolError`, so a cross-server collision cannot overwrite a tool. |
| Task Engine | `tasks/engine.ts`, `types.ts` (pure reducer + transition table), `store.ts`, `lock.ts`, `clock.ts` | Depends on narrow interfaces (`TaskToolInvoker`, `ToolMetadataLookup`, `ModelStepRunner`). |
| Config | `config/schema.ts` `loadConfigFromEnv`, `loadTaskLimits` | Centralized; invalid values fall back to safe defaults (autonomy → 0, dry-run → true); limits clamped. |
| CLI / composition | `cli.ts` (`main`, `runTaskCli`), `cli-task.ts` | Two near-duplicate composition blocks (see P4). |

- Coupling is acceptable. `tasks/` reaches tools only through `invoke`/`authorize`. The orchestrator does not know the store exists.
- Misplaced responsibilities: no significant ones.
- Minor stale comments: `orchestrator.ts:71` ("Phase 3 Task Manager"), the `orchestrator.ts:182` message ("Phase 1 … IDEA-005"), `core/task.ts:16`, `agent.ts:59/63`, the smoke-test title. See C2.

## 2. Phase 1 + 2 integration (security)

- **Authority.** `authorize()` is advisory. The engine uses it only to *avoid* executing; `invoke()` makes the binding decision immediately before validation and execution.
  - A TOCTOU between them can only go in the safe direction: if `authorize` allows and the policy then changes, `invoke` re-checks.
  - No decision is cached or reused across attempts, resumes, or recovery.
  - Misuse risk: a caller could act on `authorize()` without calling `invoke()`. But no execution path exists outside `invoke` (executors are reachable only through it in production wiring). **OK.**
- **Autonomy vs risk.** Unchanged. The task engine passes `requestedBy: "system"`, and `evaluate` does not branch on `requestedBy`; this was verified. **OK.** (Future: keep it that way; see NR3.)
- **MCP bypass.** Name collisions are rejected. Runtime `tools/list` changes are ignored. Annotations do not affect risk or idempotency. An unclassified tool is denied. **OK.**
- **Recovery, retry, cancel, pause, outcomeUnknown.**
  - These are consistent with the security model: retries only for explicitly idempotent or provably-not-sent calls; permission re-checked per attempt; no re-execution of dispatched non-idempotent steps (T8, OU-8).
  - The idempotency flag is snapshotted into the intent at `step_started`, so a config change cannot alter recovery of an in-flight step. **OK.**

## 3. Operational robustness

**CURRENT (actual):**
- **C1 (defect): torn tail + append = unreadable log.** `FileTaskStore.readEvents` correctly ignores a torn final line. But `append` blindly appends to the end of the file, so the next event is concatenated onto the fragment. That merged line becomes a corrupt *middle* line once anything follows, and `load()` then throws forever. The newly appended event is also lost on disk.
  - **Reproduction** (`/tmp/rv/torn.mts`): create a task → append a partial line → `engine.start` → `store.load` fails with `corrupt event log at line 2`.
  - A real crash mid-`append` (power loss on the Pi) leads exactly here: the next `task resume` writes recovery events.
  - Fail-closed (no execution), but the task becomes unrecoverable without hand-editing.
  - Related: `store.ts:112` ignores `writeSync`'s returned byte count. Short writes are rare on local files but would produce the same effect.
- **Snapshot vs log divergence.** Not a problem: `load()` always replays events, and `task.json` is informational.
- **Disk full.** `append` throws; `emit` reduces before appending, so in-memory and on-disk state can diverge only within a run that is already aborting with an exception. The task stays EXECUTING with its lock released, and the next resume recovers it. **OK**, apart from C1.
- **Locking.** Per-task, with safe stale reclaim. Different tasks may run concurrently, and nothing shared is written outside a task directory. **OK.**
- **Observability.**
  - Orchestrator logs are redacted.
  - The task event log stores args and outputs **unredacted** (P3).
  - Model-step logs carry the runtime's own random `sessionId`, not the task or step id (P5).
- **Config.** Typos in `VANTA_*` names are silently ignored, so the safe defaults apply (DEFERRED).

**FUTURE (hypothetical):** unbounded event-log growth (each rejected resume appends one event; IDEA-012); multi-host storage (IDEA-015).

## 4. Extensibility

| Future need | Seam today | Verdict |
|---|---|---|
| Richer memory | `memory/types.ts` interfaces only | Defer; it does not touch the safety core. |
| Model routing | `ModelProvider` interface; runtime takes one provider; `StubModelRouter` | Sufficient; defer. |
| Background jobs / scheduling | Engine API is process-agnostic; locks + pause requests already work cross-process | Sufficient; defer. |
| Bounded autonomous loop (Phase 4) | Engine runs fixed steps only; model cannot add steps (D3) | Needs P1 + P2, and ideally an approval mechanism, first. |
| MCP expansion / auth'd servers | `McpServerConfig` with `toolRisk`/`toolIdempotent`; hard-wired time server in `cli.ts` | Needs P4 (one composition root) + IDEA-006; P3 before any secret-bearing server. |
| Gateway / API / devices | None (CLI only) | P4 is the prerequisite seam. |
| Multi-agent | None | Defer. |
| Approvals | None by design (D2); `PermissionRequest` has no approval input | IDEA-008 is the natural next safety feature. |

## 5. Testing and docs

- **Invariants protected by tests:**
  - autonomy 0 executes nothing (P1–P5, T15, T16);
  - unknown/unclassified denied;
  - single model call with tools off (T21);
  - no re-execution after dispatch (T8, OU-8);
  - checkpoint before send (OU-9);
  - lock safety (LOCK-*);
  - boundaries (architecture tests, T19).
- **Gaps that matter:**
  - No test for C1, the append-after-torn-tail case. The existing T5 only tests reading.
  - No test asserting that `evaluate` ignores `requestedBy` (it would lock in NR3).
  - No test that MCP annotations (`readOnlyHint`, `idempotentHint`) cannot influence risk or idempotency. The behavior is correct today, but nothing prevents a regression.
- **Docs drift (C2):**
  - ARCHITECTURE.md:43 and :180 still call `AgentCore` a "Phase 3" placeholder, and :180 says "no Task Manager". Phase 3 is retired and the Task Engine exists.
  - Source comments/messages listed in §1 have the same drift.
  - The Phase 1 CLI hint (`cli.ts:114`) suggests `VANTA_AUTONOMY_LEVEL=1` "to allow risk-0 tools for this run". That is accurate, but it should carry the D2 wording ("configuration, not approval").
  - README, ROADMAP, TESTING and PROJECT_STATE otherwise match the code.

## 6. Security and autonomy: future bypass risks

- **`$fromStep` = a prompt-injection path into tool arguments (P1).** Model output, which can be steered by earlier tool output or web content, becomes a tool argument verbatim (`resolveArgs`). The permission check covers the *tool*, not the *argument values*. Harmless today (only `get_time`), but dangerous as soon as a write or network tool sits at or below the configured autonomy.
- **Autonomy changes mid-task.** Each resume uses the current process's autonomy (D2, intended). There is no per-attempt record of *which* autonomy authorized an execution (P2).
- **Approvals bound to tool name only.** Nothing exists yet. IDEA-008 already specifies binding to taskId, stepId, tool and an args hash; that binding is essential.
- **Idempotency source.** Local config only, explicit, snapshotted at intent. OK.
- **Lock takeover.** Only provably dead or reused owners are taken over, and it is audited. OK.
- **Env elevation.** `VANTA_AUTONOMY_LEVEL` is process-wide. Once tasks run long or in the background, a single elevated invocation authorizes every step of every task it touches (mitigated by P1, P2 and approvals; see NR4).
- **Dry-run.** With `VANTA_DRY_RUN=true` (the default), steps with risk > 0 are `SUCCEEDED` with a "[dry-run]" output, the task reports COMPLETED, and the simulated text can flow into later `$fromStep` args. This is safe, but the status display does not show that anything was simulated (P6).

## Classification

### REQUIRED / CORRECTIVE

**C1. Repair a torn tail before appending to the event log**
- **Problem:** see §3, with the reproduction. After a crash mid-write, the next resume corrupts the log permanently.
- **Solution:** when acquiring the lock, the owner (and only the owner) truncates `events.jsonl` to the last complete newline, records a `log_tail_repaired` event, then appends. Also treat a short `writeSync` as an error. Add the missing test: torn tail → resume → reload succeeds.
- **Why it matters for Vanta:** a Pi on battery or SD storage will see power loss. Crash recovery is the whole point of the store.
- **Protects:** recoverability; it preserves the fail-closed property without needing manual repair.
- **Dependencies:** none.
- **Risks/tradeoffs:** truncation must happen only under the lock and only for an unterminated last line. A corrupt *middle* line must still be refused.
- **When:** **before** the next major phase (small corrective PR).

**C2. Docs and comment drift ("Phase 3 placeholder", "no Task Manager", the Phase-1 approval message wording)**
- **Problem:** ARCHITECTURE.md:43/180 and the src comments/messages listed in §1 are out of date.
- **Solution:** a wording-only update. The src string changes belong in the C1 corrective PR, because this review must not touch `src/`.
- **Why / protects:** accurate docs for the owner and agents; D2 wording in user-facing hints.
- **Dependencies:** none.
- **Risks/tradeoffs:** none.
- **When:** with C1.

### PROPOSED

Each item below is also recorded in AGENT_IDEAS.md under the IDEA id shown.

**P1 / IDEA-016. `$fromStep` provenance guard**
- **Problem:** model output flows verbatim into tool args; authorization ignores where argument values came from.
- **Solution:** mark resolved args as model-derived and record that in events. A policy option (default: deny when a model-derived value targets a tool with risk ≥ 1) is enforced in the orchestrator or Permission Engine, which gains a `derivedFromModel` request field. Schema `enum`/`pattern` constraints are still checked as usual.
- **Why:** Phase 4 loops amplify injection.
- **Enables/protects:** safe chaining of model and tool steps.
- **Dependencies:** none (it touches the permission request type additively).
- **Risks/tradeoffs:** blocks some legitimate chains; needs an owner policy.
- **When:** before Phase 4.

**P2 / IDEA-017. Per-attempt authorization audit in task events**
- **Problem:** events do not record which decision, reason, autonomy level and risk authorized each execution.
- **Solution:** add `decision {kind, reason, autonomyLevel, riskLevel}` to `step_dispatched`/`step_finished`.
- **Why:** forensics once autonomy varies between resumes, and a prerequisite for approvals.
- **Dependencies:** none.
- **Risks:** slightly larger events.
- **When:** before Phase 4 or approvals.

**P3 / IDEA-018. Redaction / sensitivity handling for persisted task data**
- **Problem:** `events.jsonl` and `task.json` store args and outputs in plaintext, without the logger's redaction.
- **Solution:** apply `redactValue` to persisted outputs/args (keep the raw values in memory for `$fromStep`), plus a per-tool `sensitiveOutput` flag. Document the file permissions (0600/0700).
- **Why:** required before authenticated MCP servers or secret-bearing tools.
- **Dependencies:** IDEA-006.
- **Risks:** redaction can hide data needed for debugging.
- **When:** before MCP expansion.

**P4 / IDEA-019. Single composition root (`buildServices(config)`)**
- **Problem:** `cli.ts` builds registry, gateway, permissions and orchestrator twice (`main`, `runTaskCli`). A future gateway or API would add a third copy and risk divergent wiring (e.g. a forgotten denylist).
- **Solution:** extract one factory module used by every interface; test that every interface gets the same permission policy.
- **Why:** prevents wiring drift, which is itself a bypass vector.
- **Dependencies:** none.
- **Risks:** a minor refactor.
- **When:** before MCP config, a gateway, or new interfaces.

**P5 / IDEA-020. Task/step correlation in model-step logs**
- **Problem:** `VantaRuntime` logs use a per-process random `sessionId`, not the task or step.
- **Solution:** an additive `runTurn` option `{correlation: {taskId, stepId, attempt}}` for the logger child.
- **Why:** observability of long runs.
- **Dependencies:** none.
- **Risks:** none.
- **When:** before Phase 4 (small).

**P6 / IDEA-021. Surface dry-run simulation in task results**
- **Problem:** simulated steps display as SUCCEEDED, and tasks as COMPLETED, with no indicator.
- **Solution:** `task status` shows `lastResultStatus=dry_run_simulated`. Optionally add a `simulated` flag on the task, and refuse `$fromStep` from simulated outputs.
- **Why:** prevents the owner from believing an effect happened.
- **Dependencies:** none.
- **Risks:** none.
- **When:** with C1 (trivial) or before the first real write tool.

**Approval mechanism (existing IDEA-008, still PROPOSED):** recommended as the next feature phase (see below).

### DEFERRED

- Event-log compaction, retention and cleanup (IDEA-012).
- Warnings for unknown or misspelled `VANTA_*` variables.
- Force-exit on a second Ctrl-C.
- MCP `tools/list_changed` handling; re-registration must re-classify.
- Multi-host leases (IDEA-015).
- Mid-step pause (IDEA-013).
- Per-tool `isError` partial-effect flag (IDEA-014).
- Memory (Phase 5), routing (6), background workers and scheduling (7), multi-agent (8), devices (9).
- Windows lock semantics.

### NOT RECOMMENDED

- **NR1. Caching permission decisions across attempts or resumes.** This is what makes D2 and the TOCTOU-safe direction work; the evaluation is cheap.
- **NR2. Trusting MCP annotations (`readOnlyHint`, `idempotentHint`) for risk or idempotency.** They are server-controlled and must remain hints only.
- **NR3. Letting `requestedBy: "system"` (task steps) carry more authority than `model`.** Task steps are user-defined, but their args can be model-derived (P1).
- **NR4. Storing an autonomy level in the task record that can *raise* the process level.** That would be self-authorization through a data file. A per-task *ceiling* (min of process and task) is acceptable and could be part of the approvals work.
- **NR5. Replacing the JSONL store with a database now.** The current store is correct apart from C1, and dependency-free on the Pi.
- **NR6. A single global data-dir lock.** Per-task locks are sufficient and allow concurrency.
- **NR7. Auto-migrating legacy or malformed locks.** Already owner-rejected; refusal is the safe behavior.

## Recommended next step

1. **Phase 2.1 (corrective, small): C1 + C2**, optionally with P5 and P6 (trivial, additive). One PR, no new capability.
2. **Then the next feature phase: bounded per-step approvals (IDEA-008), including P1 and P2**, before the Phase 4 autonomous loop.
   - **Why approvals first:** today the only way to make any tool run is process-wide elevation. A Phase 4 loop combined with process-wide elevation is exactly the dangerous mix: model-proposed steps executing under blanket authority.
   - Approvals bound to {task, step, tool, args hash}, together with argument provenance (P1) and per-attempt audit (P2), give Phase 4 a safe authorization primitive.
   - It could be numbered "Phase 3" (reusing the retired number is *not* recommended; the mapping is documented) or "Phase 4a". The owner decides.
3. P4 (composition root) should precede any MCP-config (IDEA-006) or gateway work, whenever that is scheduled.

## Decisions for the owner

1. Approve C1/C2 as a corrective Phase 2.1 PR (it touches `src/store.ts`, `src/` strings and tests).
2. Choose the next feature phase: approvals (recommended) vs Phase 4 vs MCP config. Also choose its number or name.
3. Policy for P1: default-deny model-derived args into tools with risk ≥ 1, or something else?
4. Whether persisted task data should be redacted (P3), and whether that should wait for IDEA-006.
5. Whether to accept P5 and P6 into Phase 2.1.

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once releases begin.

## [Unreleased]

### MCP Stage M4 — Approval-invalidation E2E suite & final docs (ADR-019, MCP-D1…MCP-D16)

Completes MCP Configuration & Gateway (Stages M1–M4).

- **Added (`tests/mcp/approval-invalidation-e2e.test.ts`, `tests/fixtures/approval-stdio-server.ts`):** 13 end-to-end tests over configured multi-server stdio servers covering happy-path approval grant/resume (static and goal mode), invalidation on `inputSchema` drift, local risk-map changes, approval-ceiling change and server `id` change, fail-closed denial for tools removed from the local `tools` map, deny-list precedence, hung discovery within `startupTimeoutMs` (closing the M3 test gap), and post-dispatch `callTimeoutMs` → ADR-014 A4 `BLOCKED`.
- **Docs:** `ARCHITECTURE.md`, `TESTING.md`, `PROJECT_STATE.md`, `.env.example` (documents `VANTA_MCP_CONFIG`, envPassthrough-only).
- **Not changed:** no production code under `src/**` (no bug exposed), `docs/adr/**`, dependencies; no unapproved ideas (`MCP-GW-I-01`..`MCP-GW-I-13`).

### MCP Stage M3 — Lifecycle, timeouts, caps, stderr capture & cleanup (ADR-019, MCP-D1…MCP-D16)

- **Changed (`src/mcp/client.ts`):** piped child stderr with byte counting; pending-connect tracking and `abortPending`; tools/list page cap (16) and cursor-loop detection; per-server call serialization (1 in-flight) with slot acquired before dispatch on the executor path; per-server `callTimeoutMs` cap; deterministic 64 KiB output truncation; SIGKILL of children that survive close; idempotent removable exit hook (`installMcpExitCleanup`).
- **Changed (`src/mcp/configured-servers.ts`):** `startupTimeoutMs` budget across connect and discovery, abort of pending children on startup failure, `callTimeoutMs` passed to the gateway, 256 total discovered tools cap across servers, exit-hook installation.
- **Added (tests):** `tests/mcp/lifecycle-hygiene.test.ts` (13 tests) and fixture `tests/fixtures/lifecycle-stdio-server.ts`; `tests/architecture.test.ts` (`M3-1`…`M3-5`).
- **Not changed:** `src/security/**`, `src/tools/**`, `src/core/**`, `src/tasks/**`, `src/cli*.ts`, `docs/adr/**`, dependencies; no M4 suite and no unapproved ideas.

### MCP Stage M2 — CLI wiring (ADR-019, MCP-D1…MCP-D16)

- **Changed (`src/cli.ts`):** connecting paths load `VANTA_MCP_CONFIG` via `loadMcpConfig` and build servers through `buildMcpServerConfigs` + `ConfiguredMcpGateway`; offline task commands and chat `--no-tools` never read the config (S3-D6). Invalid or missing configured file fails startup (exit 1), no fallback.
- **Added (`src/mcp/configured-servers.ts`):** config-to-server mapping (builtin `vanta-time`, stdio with envPassthrough-only child env), local-tools-map-only classification, unclassified for unlisted or non-representable-schema tools, required vs optional server failure handling, runtime cross-server bare tool-name collision failure before seal.
- **Added (tests):** `tests/mcp/cli-mcp-wiring.test.ts` (12 tests) and fixture `tests/fixtures/config-stdio-server.ts`; `tests/architecture.test.ts` (`M2-1`…`M2-3`, `M1-3` updated for M2 wiring, narrow `A-4` allowance for `mcp/configured-servers.ts` → `security/canonicalization.js`).
- **Not changed:** `src/mcp/client.ts` lifecycle (Stage M3), `src/security/**`, `src/tools/**`, `src/core/**`, `src/tasks/**`, `docs/adr/**`, dependencies; no unapproved ideas.

### MCP Stage M1 — Config loader (ADR-019, MCP-D1…MCP-D16)

- **Added (`src/mcp/config.ts`):** pure `VANTA_MCP_CONFIG` loader: 64 KiB cap, `parseStrictJson`, strict closed-key v1 schema, stdio only, `builtin: "vanta-time"`, local `tools` risk map (0–4, `idempotent` default false), max 8 servers, cross-server declared tool-name collision rejection, `envPassthrough` with dangerous-name denylist, literal `env` maps rejected, file hygiene (regular file, no symlink, owner = current user, no group/world write), deep-frozen output, shared Pi limit constants (`MCP_MAX_SERVERS`, `MCP_MAX_LIST_PAGES`, `MCP_MAX_TOOLS_TOTAL`, `MCP_MAX_TOOL_OUTPUT_BYTES`). Unset means built-in `vanta-time` default; set but missing/invalid fails loudly.
- **Added (tests):** `tests/mcp/config.test.ts` (21 tests); `tests/architecture.test.ts` (narrow `A-4` allowance for `mcp/config.ts` → `security/canonicalization.js`, `M1-1`…`M1-4`).
- **Deviation noted:** ADR-019 §4.2 allowed non-secret literal `env` constants; Stage M1 rejects any literal `env` map (stricter, per implementation brief).
- **Not changed:** no CLI wiring (Stage M2), `src/mcp/client.ts` (Stage M3), `src/security/**`, `src/tools/**`, `src/core/**`, `src/tasks/**`, `src/cli*.ts`, `docs/adr/**`, dependencies; no unapproved ideas (`MCP-GW-I-01`..`MCP-GW-I-13`).

### Phase 4 Stage 3 — `vanta task goal` CLI & `InMemoryTransport` MCP E2E (ADR-018 complete, P4-D1…P4-D8)

- **Changed (`src/cli.ts`, `src/cli-task.ts`):**
  - Added `vanta task goal "<goal>" [--max-cycles <n>] [--max-tokens <n>] [--name <text>]` with `parseGoalCliArgs` strictly clamping budget flags via `clampLoopLimit` (P4-D5) and rejecting unknown/forbidden flags (`--yes`, `--auto-approve`, `--unbounded`) with exit code `64`.
  - Injected `parseStrictJson` (P4-D7), `loopLimits`, `loopModel` (structured JSON adapter over `OllamaProvider` with `tools: undefined`, `temperature: 0`), and `toolCatalog` into `TaskEngine` from `src/cli.ts` (keeping zero `src/security/` imports in `src/tasks/`).
  - Preserved `S3-D6`: MCP tool connections run only for `run`, `resume`, `request-approval`, and `goal` (read-only/offline commands `status`, `approvals`, `approve`, `reject`, `revoke`, `pause` still skip MCP startup).
  - Updated `formatTask` and `task status` list output for goal-mode tasks (`[goal]`, `goal`, `loop` usage counters, `stopReason`, `answer`) with `\uXXXX` bidi/control escaping via `escapeForDisplay`.
- **Added (tests):** `tests/tasks/goal-e2e.test.ts` (6 end-to-end tests over real `InMemoryTransport` MCP + `SdkMcpGateway` + `PolicyPermissionEngine` + `ApprovalRequestBuilder` + `parseStrictJson` + `TaskEngine`: multi-cycle completion, HITL approve+resume without re-planning, denial & stall stops, ADR-014 A4 timeout → `BLOCKED`, CLI flag clamping & forbidden flag rejection, bidi/control display escaping); `tests/architecture.test.ts` (`P4-7`, narrow `A-4` & `S0-2` updates).
- **Not changed:** `src/security/**`, `src/tools/**`, `src/core/**`, `docs/adr/**`, dependencies; no unapproved ideas (`P4-I-01`..`P4-I-04`) or MCP M1 work.

### Phase 4 Stage 2 — Bounded Autonomous Execution Loop Engine (ADR-018, P4-D1…P4-D8)

- **Added (`src/tasks/loop-engine.ts`):** Goal-driven bounded execution loop (`runGoalLoop`) running on top of the single-log Task Engine (`events.jsonl`, `O_EXCL` lock, `ApprovalRequestBuilder`, `TaskToolInvoker`):
  - Single combined `PLAN + EVALUATE` structured JSON call per cycle (`structured: true`, `tools: undefined`, `temperature: 0`, parsed via injected `StrictJsonParser` port per P4-D7 — zero `src/security/` imports).
  - Max 1 sequential tool call per cycle; deterministic in-band `OBSERVING` via `step_finished` with bounded `maxObservationChars` sliding window.
  - Synthesizes `rawArgs = { [k]: { $fromStep: plannedBy } }` (P4-D6) so Stage 1 `provenanceFor()` auto-tags `model_output:<planId>` and transitive `simulated:<planId>` taint with zero Stage 1 changes.
  - Full HITL `AWAITING_APPROVAL` pause/resume without re-planning, atomic `GRANTED → CONSUMED` on `step_dispatched`, ADR-017 §8 `authorization` audit, P4-D4 denial feedback with `consecutiveErrors` cap, `(tool, argHash)` stall/oscillation detection, all clamped `LoopLimits`, and unconditional ADR-014 A4 `BLOCKED` (`outcomeUnknown: true`) on post-dispatch unknown outcomes.
- **Changed (`src/tasks/engine.ts`):** Added `createGoal()`, optional `loopModel`/`parseStrictJson`/`loopLimits`/`toolCatalog` ports, unified tool-spec/args/provenance resolution for static and goal planned steps, `PLANNING`/`EVALUATING` crash recovery, and `runTask()` delegation to `runGoalLoop` while keeping static Phase 2 tasks 100% unchanged and zero `src/security/` imports.
- **Added (tests):** `tests/tasks/loop-engine.test.ts` (multi-cycle completion, `give_up`, autonomy 0 HITL approve+resume without re-planning, P4-D4 denial recovery & cap, stall detection, all 6 hard budgets + observation truncation, forged/duplicate-key planner rejection, ADR-014 A4 `BLOCKED` without replay, transitive dry-run taint); `tests/architecture.test.ts` (`P4-5`, `P4-6`).
- **Not changed:** no CLI `vanta task goal` yet (P4-Stage 3), `src/security/**`, `src/tools/**`, `src/core/**`, `src/cli*.ts`, `docs/adr/**`, dependencies.

### Phase 4 Stage 1 — Bounded Autonomous Execution foundation (ADR-018, P4-D1…P4-D8)

- **Added (`src/tasks/loop-types.ts`):** Pure, zero-`security/`-import planner schema & strict closed-key parser (`parsePlannerAction` with injected `StrictJsonParser` port per P4-D7, rejecting duplicate keys, unknown keys, and forged approval/budget fields), `LoopLimits`, `LoopUsage`, `LoopStopReason`, `(tool, argHash)` stall fingerprinting (`actionFingerprint`, `isRepeatedAction`), conservative token fallback (`estimateTokensFromChars`), and pure `checkLoopBudgets`.
- **Changed:**
  - `src/config/schema.ts`: added `LoopLimits`, `LOOP_LIMIT_SPECS`, `clampLoopLimit`, `loadLoopLimits`, and `VantaConfig.loopLimits` per P4-D5 (`maxCycles` 5/[1,20], `maxModelCalls` 6/[1,25], `maxTokens` 32k/[1k,200k], `maxConsecutiveErrors` 2/[1,5], `maxObservationChars` 12k/[2k,32k], plus `maxToolCalls` & `maxDurationMs`).
  - `src/tasks/types.ts`: activated reserved `PLANNING` and `EVALUATING` statuses for goal tasks (`GOAL_TRANSITIONS`, `canTransitionForMode`), added optional `mode?: "steps" | "goal"` and additive goal/cycle/plan/usage/finish `TaskEvent` variants with strict monotonic counter validation in `reduce()` and 100% backward-compatible replay of pre-Phase-4 logs.
- **Added (tests):** `tests/tasks/loop-types.test.ts` (planner strict parsing, budget clamps, stall detection, goal state machine, monotonic reducer, legacy replay); `tests/architecture.test.ts` (`P4-1…P4-4`).
- **Not changed:** no loop runtime execution yet (P4-Stage 2), no CLI `vanta task goal` yet (P4-Stage 3), `src/security/**`, `src/tools/**`, `src/core/**`, `src/cli*.ts`, `src/tasks/engine.ts`, ADRs, dependencies.

### Stage 5 — Provenance hardening & ADR-017 §8 authorization audit (ADR-017 complete, S5-D1…S5-D5)

- **Fixed (transitive simulated taint, S5-D1):** Added `isStepTaintedBySimulation` (`simulated || usedSimulatedInput`) in `src/tasks/engine.ts`, updated `usesSimulatedInput` for both `$fromStep` tool chains and model steps consuming prior simulated outputs, and wired it at all three provenance call sites. Prevents 2-hop+ dry-run taint bypasses across tool and model steps with zero changes to Stage 1 `approval-types.ts` or frozen vectors.
- **Added (`src/security/audit.ts`, S5-D2):** Pure, decision-free audit helper computing domain-separated `argHash` (`SHA-256("vanta-args-v1\n" || canonicalize(args))`, fail-closed `null` on unrepresentable args) and deep-frozen `AuthorizationAuditRecord` (`decision`, `rule`, `reason`, `riskLevel`, `autonomyLevel`, `approvalMaxRisk`, `policyFingerprint`, `tool` metadata + `schemaHash`, `argHash`, `provenance`, `approvalId | null`, `bindingHash | null`), wired via `ApprovalRequestBuilder.buildAudit` from `src/cli.ts`.
- **Changed (S5-D3, S5-D4):**
  - `src/tasks/types.ts`: added `AuthorizationAuditTool`, `AuthorizationAuditRecord`, optional `authorization?` on `step_dispatched` and `step_finished`, and optional `lastAuthorization?` on `StepRecord` with backward-compatible replay of pre-Stage-5 logs.
  - `src/tasks/engine.ts`: attaches `authorization` to every tool `step_dispatched` and undispatched tool `step_finished` (`require_approval`, `deny`, `invalid_arguments`, `dry_run_simulated`, pre-dispatch error/cancel) without raw `args` or duplicated approver identity; emits flat `task.authorization` telemetry via `Logger` (avoiding key `"authorization"` in `fields` so `logger.ts` `SECRET_KEY_PATTERN` never redacts it).
  - `src/cli-task.ts`: displays a compact `\uXXXX`-escaped `auth:` line in `task status` when `lastAuthorization` is present.
- **Added (tests, S5-D5 — 86/86 ADR-017 coverage):** `tests/tasks/provenance-audit.test.ts` (`argHash`, `buildAuthorizationAudit` freeze/null-scoping, `SA-72…SA-77`, `SA-80`, `SA-81`, `SA-85`, transitive 2-hop/3-hop taint across tool+model steps, `events.jsonl` join on `approvalId`, flat `task.authorization` telemetry non-redaction, pre-Stage-5 replay); `tests/architecture.test.ts` (`A-4` narrow update for `audit.ts` + `S5-1…S5-4`).
- **Not changed:** Stage 1/2 security modules & frozen vectors, `src/tools/**`, `src/core/runtime.ts`, `src/observability/logger.ts`, `docs/adr/**`, dependencies.

### Stage 4 — ADR-014 A4 conformance & Scoped Approvals atomic consumption/execution (ADR-017, S4-D1…S4-D6)

- **Fixed (ADR-014 A4 conformance, blocker B4):** Removed all three post-dispatch idempotency deviations in `src/tasks/engine.ts` (`recover`, `classifyTool` cancel, `classifyTool` timeout/exception). Any unknown outcome after `step_dispatched` now enters `BLOCKED` (`outcomeUnknown: true`) regardless of tool idempotency.
- **Changed:**
  - `src/tools/orchestrator.ts`: added optional `approval?: ApprovalContext` to `ToolInvocationRequest`/`authorize()`, passed `PermissionDecision` to `onDispatch`, gated `allow_with_approval` on a synchronous `onDispatch` hook + non-empty `approvalId`, and enforced Step 9 schema validation before Step 10 `markDispatched`.
  - `src/tasks/types.ts`: added optional `approvalId` and `bindingHash` to `step_dispatched` and atomic `GRANTED → CONSUMED` reduction via Stage 1 `approvalTransition`.
  - `src/tasks/engine.ts` & `src/cli.ts`: added `prepareExecution` to `ApprovalRequestBuilder` (zero `security/` imports in `engine.ts`), wired approval-aware `resume`/`runStep` with frozen `authReq.args`, lazy expiry, binding-mismatch `approval_invalidated` (zero auto re-request), policy-now-allows without consumption, and pre-dispatch failure preservation (`S4-D3`).
- **Added (tests):** `tests/tasks/approval-execution.test.ts` (`SA-49…SA-63`, `SA-82`, `SA-32`, `SA-36`, `SA-84`, O-4 frozen args over `InMemoryTransport` MCP); `tests/tasks/outcome.test.ts` (`OU-10…OU-12`); `tests/architecture.test.ts` (`S4-1…S4-4`). Updated A4-affected tests in `tests/tasks/engine.test.ts`, `tests/tasks/recovery.test.ts`, and `tests/security/permission-approval.test.ts`.
- **Not changed:** `src/tools/permissions.ts`, Stage 1/2 security modules & frozen vectors, `src/core/runtime.ts`, `docs/adr/**`, dependencies.

### Stage 3 — Scoped Approvals CLI lifecycle & persistence (ADR-017, S3-D1…S3-D6)

- **Added:** CLI subcommands `vanta task approvals [id]`, `request-approval <id> <step> [--ttl <sec>]`, `approve <id> <step> --hash <prefix>`, `reject <id> <step> [--reason <text>]`, and `revoke <id> <approvalId> [--reason <text>]` in `src/cli-task.ts`, with `\uXXXX` escaping for control/non-ASCII/bidi characters.
- **Changed:**
  - `src/tasks/types.ts`: additive approval `TaskEvent` variants and `TaskRecord.approvals?` reduced via Stage 1 `approvalTransition`.
  - `src/tasks/engine.ts`: injected `ApprovalRequestBuilder` port, lifecycle hooks (first eligible reach → `PENDING`, cancel → `REVOKED`, `COMPLETED`/`FAILED` → `INVALIDATED`), and lock-guarded lifecycle methods.
  - `src/cli.ts`: injects `approvalBuilder` from `createSecuritySetup`; skips MCP connection for `approvals`/`approve`/`reject`/`revoke`.
  - `src/cli-task.ts`: wires `parseStrictJson` into `task run <file.json>` (rejects duplicate keys).
  - `src/config/schema.ts`: adds `VANTA_APPROVAL_TTL_MS` (`[60s, 24h]`, default 15m) and `VANTA_APPROVAL_MAX_RISK` (`[0, 3]`, default 2).
- **Added (tests):** `tests/tasks/approval-lifecycle-cli.test.ts` (SA-11, SA-37…SA-48, SA-70, SA-78, bidi escaping, config clamping, reducer integrity); `tests/architecture.test.ts` (narrow S0-5/A-4 refinement per S3-D2 + S3-1…S3-4).
- **Not changed:** atomic consumption / tool execution on `allow_with_approval` (Stage 4), `engine.ts` A4 deviations, `src/tools/permissions.ts`, `src/tools/orchestrator.ts`, Stage 1 modules/frozen vectors, ADRs, dependencies.

### Stage 2 — Scoped Approvals Permission Engine integration (ADR-017, D-1…D-10)

- **Added:** `src/security/approval-context.ts` (`buildAuthorizationRequest`, `toApprovalContext`, `AuthorizationRequest`, `FrozenToolView`).
- **Changed:**
  - `src/tools/permissions.ts`: additive `allow_with_approval` (`scoped_approval`), eligibility checks, risk ceiling from frozen policy (default 2, clamped [0, 3], risk 4 never), candidate validation (state GRANTED, expiry, identity, binding hash, D-6 extra checks). Still imports only `core/types`.
  - `src/tools/orchestrator.ts`: fail-closed gate so only `permission.kind === "allow"` executes (`allow_with_approval` → `approval_required` until Stage 4).
  - `src/security/policy-snapshot.ts` & `src/security/setup.ts`: `PolicySnapshot.approvalMaxRisk` (default 2, clamped [0, 3]) passed into PE.
- **Added (tests):** `tests/security/{permission-approval,approval-context}.test.ts` (SA-25…SA-36, SA-64…SA-71, 1200-case vendored ADR-012 byte-identity, D-4 orchestrator gate, D-6 checks, D-8 classification agreement, seeded property tests); `tests/architecture.test.ts` (A-4 refined per D-10, S2-1…S2-7 added, side-effect/dynamic import detection hardened).
- **Not changed:** no-approval behavior (byte-identical), `src/tasks/**`, CLI, `src/index.ts`, Stage 1 modules and frozen vectors, ADRs, A4 runtime deviations, dependencies.

### Stage 1 — Scoped Approvals data model + canonicalization (ADR-017, 2026-10-07)

- **Added:** `src/security/canonicalization.ts` (`vanta-jcs-v1`, `parseStrictJson`), `src/security/hashing.ts` (domain-separated SHA-256), `src/security/policy-fingerprint.ts` (minimal policy projection + fingerprint), `src/security/approval-types.ts` (envelope, binding hash, schema hash, provenance labels, nonce, pure lifecycle table).
- **Added (tests):** `tests/security/{canonicalization,hashing,policy-fingerprint,approval-binding,provenance,approval-lifecycle}.test.ts`, `tests/fixtures/rfc8785-vectors.json`; architecture tests S0-4 refined, S0-4c and A-1…A-6 added.
- **Added (dev):** `canonicalize@5.1.0` (exact pin, devDependency only; differential test reference).
- **Frozen vectors (ADR-017 §5.6):** schema `f928ae8c…cbec4`, policy `fc406328…97421`, binding `1576c5f3…41c3`.
- **Not changed:** authorization behavior, the Permission Engine, `src/tasks/**`, `src/tools/**`, Stage 0 setup/snapshot, CLI, `src/index.ts`, task-file parsing, persistence. No durable approval events: "Stage 1 defines the approval event/types semantics necessary for the model, but does not implement durable approval event persistence. Durable event recording belongs to the later stage that introduces approval persistence/consumption."

### Stage 0 — Shared security setup (P4 / IDEA-019, 2026-10-07)

- **Added:** `src/security/policy-snapshot.ts` (deep-frozen `PolicySnapshot`, `POLICY_VERSION = 1`) and `src/security/setup.ts` (`createSecuritySetup`, the single construction path; `createSecurityCore` for test harnesses only).
- **Changed:**
  - `cli.ts` (both roots) builds through the factory.
  - `taskMain` takes the policy snapshot (a number is still accepted).
  - `PolicyPermissionEngine` keeps a frozen copy of its policy; its rules are unchanged.
  - `InMemoryToolRegistry` gains `seal()`, `RegistrySealedError` and a `ReadonlyToolRegistry` type.
  - New exports were added; existing constructor exports are kept.
- **Not changed:** the Task Engine (`src/tasks/**`), env vars, file and event formats, MCP connection timing, approval behavior.
- **Tests:** architecture boundaries S0-1…S0-13, `tests/security-setup.test.ts` (incl. the 1200-case ADR-012 parity matrix); the test helpers build through the factory.

### Phase 2.1 — Task Engine hardening (ADR-015, 2026-10-07)

- **C1:** crash-safe event-log tail repair under the lock (`log_tail_repaired`); `ShortWriteError` for short writes; mid-log corruption still fatal.
- **C2:** stale phase wording fixed; the CLI and orchestrator messages say that changing autonomy is configuration, not approval.
- **P5:** `TurnOptions.logContext`; model-step logs carry `taskId`/`stepId`/`attempt`.
- **P6:** `simulated` / `usedSimulatedInput` markers on steps and tasks, shown in `task status`.
- **Docs:**
  - ADR-015 (Phase 2.1) and ADR-016 (direction: scoped approvals, provenance, audit; accepted in principle, not implemented).
  - ROADMAP conceptual sequence.
  - IDEA statuses per owner decisions: 008, 016, 017, 019 APPROVED; 018 DEFERRED; 020, 021 IMPLEMENTED.
- **Tests:** 9 new; 127 passed, 2 skipped.

### Docs — post-Phase-2 architecture review (2026-10-07)

- Added `docs/reviews/2026-10-07-post-phase-2-review.md`: grade B+; corrective items C1 (torn-tail append corruption) and C2 (docs drift); PROPOSED P1–P6.
- Added PROPOSED ideas IDEA-016 to IDEA-021.
- PROJECT_STATE: Phase 2 merged; next phase TBD by the owner.

### Added — Phase 2 review changes (ADR-014 addendum, 2026-10-07)

- `task pause <id>`: cooperative and cross-process (a `control/pause-request` file, consumed at step boundaries). It never aborts an in-flight step. A crashed owner's task is recovered directly.
- Safe stale-lock recovery (`src/tasks/lock.ts`). The lock records the owner's pid, hostname, start time and ownerId; it is reclaimed only when provably stale, with a race-checked reclaim and a `lock_reclaimed` audit event. Locks are released only by their owner, including on exit and SIGTERM.
- Dispatch-aware `outcomeUnknown`: `onDispatch`, `reportsDispatch`, `dispatched`, and the `step_dispatched` checkpoint. Pre-dispatch failures are now known failures. Recovery distinguishes intent-only from dispatched.
- Tests: 26 new; 118 passed, 2 skipped.

### Added — Phase 2 Task Engine (ADR-014, 2026-10-07)

- `src/tasks/`: pure state machine and reducer (`types.ts`), JSONL event log + atomic snapshot + O_EXCL lock store (`store.ts`), injectable clock (`clock.ts`), and the engine (`engine.ts`). Steps run sequentially. A tool step goes via the ToolOrchestrator only; a model step is one call with tools disabled. Includes the `$fromStep` output reference, configurable limits, retry with backoff for explicitly idempotent steps, cooperative cancel and pause, and crash recovery without auto-resume.
- CLI: `vanta task run <file> | status [id] | resume <id>`; Ctrl-C cancels.
- Additive Phase 1 changes:
  - `ToolInvocationRequest.signal`;
  - result status `cancelled`;
  - `failureKind`;
  - `ToolOrchestrator.authorize()` (authorization-only check);
  - `ToolDefinition.idempotent` (default false);
  - `McpServerConfig.toolIdempotent` (`get_time` declared idempotent);
  - `VantaConfig.taskLimits`, read from the `VANTA_TASK_*` env vars.
- Tests: 41 new (T1–T29 plus one per limit). Total 92 passed, 2 skipped.

### Changed — ADR-014 accepted (docs, 2026-10-07)

- ADR-014 Accepted, with owner decisions D1–D10 recorded. The roadmap is renumbered: Tool System is folded into Phase 1, the Task Engine is Phase 2, and the number 3 is retired.
- IDEA-008 and IDEA-009 reworded: autonomy changes are not approvals, and BLOCKED has no exits in Phase 2. The suggested phases of ideas that pointed at the old 2/3 are now "unassigned".
- Example task files added in `examples/tasks/`.

### Added — Phase 2 planning (docs only, 2026-10-07)

- ADR-014 (Proposed): smallest viable Task Engine for bounded multi-step tasks. Covers the state machine, JSONL and atomic-snapshot persistence, execution through the ToolOrchestrator only, retry classes and budgets, AbortSignal cancellation, checkpoints and crash recovery, autonomy (ADR-012 unchanged), scope lists, and a test matrix. No code changes.
- IDEA-008 to IDEA-012 (PROPOSED): bound task-level approvals, owner resolution of unknown outcomes, cross-process task control, step output templating, event-log retention.
- PROJECT_STATE: Phase 1 merged; roadmap-numbering open question recorded.

### Added — Phase 1 (Minimum Viable Agent)

- `OllamaProvider` (`src/model/providers/ollama.ts`): `/api/chat` with tools, injectable fetch, normalized `ModelError` codes.
- `SdkMcpGateway` (`src/mcp/client.ts`) on `@modelcontextprotocol/sdk` 1.32.1: stdio or injected transport, tool discovery into the registry with locally assigned risk (unclassified → LEVEL 4), callTool, close.
- In-repo read-only MCP server `vanta-time` exposing `get_time` (LEVEL 0).
- `AjvArgumentValidator`: JSON Schema validation of tool arguments, run only after authorization and before execution.
- `PolicyPermissionEngine`: deterministic denylist > allowlist > risk ≤ autonomy policy with rule ids and reasons.
- `DefaultToolOrchestrator`: structured results for success, tool_error, timeout, denied, approval_required, invalid_arguments, unknown_tool, dry_run_simulated, and skipped.
- `VantaRuntime`: one bounded tool round (≤2 model calls, ≤3 tool calls per turn).
- Structured logger with recursive redaction and a stderr JSON sink; thin CLI `npm run vanta`.
- New config keys: `VANTA_TOOL_ALLOWLIST`, `VANTA_TOOL_DENYLIST`, `VANTA_TOOL_TIMEOUT_MS`, `VANTA_MODEL_TIMEOUT_MS`, `VANTA_MAX_TOOL_CALLS`.
- Tests: provider, MCP discovery (in-memory + stdio), authorized/denied/malformed/failure/timeout paths, cap, dry-run, policy, redaction, architecture import boundaries; opt-in live Ollama test.
- ADR-007 to ADR-013. IDEA-004 to IDEA-007 (PROPOSED).

### Changed

- Docs (2026-10-07): ADR-012 addendum documents the intentional pipeline ordering (identification → permission/risk → authorization → validation → execution) and its consequence: at autonomy 0, malformed requests return `approval_required`, not `invalid_arguments`. Phase 1 is approved for merge by the owner.
- **ADR-012 revised 2026-10-07 per owner:** risk and autonomy are separate. Autonomy 0 requires manual confirmation for every tool call, so even risk-0 tools return `approval_required` (AWAITING_APPROVAL) and are not executed. Autonomy N ≥ 1 allows classified tools with risk ≤ N and denies risk > N. Unknown and unclassified tools are denied at every level. The first (2026-10-06) version, which let autonomy 0 run risk-0 tools, was rejected.
- Orchestrator pipeline is now permission → validate → execute. Unknown tool names go through the Permission Engine (`denied` / `unknown_tool`); the separate `unknown_tool` result status was removed.
- `ToolDefinition.riskClassified` added. MCP tools without local classification are marked unclassified.
- CLI prints an explicit APPROVAL REQUIRED notice with the elevation hint.
- Tests: owner policy suite (`tests/permission-policy.test.ts`, P1–P5). Execution tests elevate explicitly (autonomy 1).
- ADR-003 accepted (TypeScript + Node 20+ + Vitest).
- Dry-run no longer auto-allows in the Permission Engine. It simulates allowed tools with risk > 0.
- Vitest 2 → 4.1.11 (Node 20 compatible; clears audit findings). Runtime dependencies are pinned exactly.

### Removed

- Phase 0 stubs `StubPermissionEngine`, `StubToolOrchestrator`, `StubMcpGateway` (replaced by real implementations).

## [Phase 0] - 2026-10-06

### Added

- Phase 0 architecture scaffolding: root documentation set (README, ARCHITECTURE, ROADMAP, PROJECT_STATE, DECISIONS, AGENT_IDEAS, TODO, TESTING, DEVELOPMENT, SECURITY, CONTRIBUTING, CHANGELOG).
- Apache-2.0 LICENSE (Copyright 2026 MetaMatrix Labs LLC).
- TypeScript interface skeleton (`src/`) for Agent Core, Task lifecycle, Model Provider/Router, Tool Registry, Permission Engine, Tool Orchestrator, MCP Gateway, Memory types, Observability/redaction, and Config schema.
- Vitest smoke tests proving harness, config defaults, redaction, registry risk filter, and permission stub behavior.
- `.env.example` and `.gitignore` (no real credentials).

### Notes

- No runnable autonomous agent yet. Phase 1 will wire a local model response, then one MCP tool.

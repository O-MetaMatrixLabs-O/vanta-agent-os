# Testing Strategy

## Goals

- Prove interfaces and safety boundaries early.
- Never run unbounded autonomy in CI.
- Stay friendly to Raspberry Pi 5 resource limits.

## Layers

### Unit

- **Permission Engine** — allow / deny / require_approval across autonomy levels and dry-run.
- **Tool Registry** — registration, lookup, risk filtering (LEVEL 0–4).
- **Redaction** — secret-looking keys scrubbed from log fields.
- **Config** — defaults favor autonomy 0 and dry-run.
- **Task status enums** — lifecycle constants stable.

### Integration

- **MCP with mock server** — list tools / call tool without real network side effects (Phase 1+).
- **Orchestrator path** — registry → permission → stub/mock invoke.
- Prefer in-process mocks over live Ollama in CI; optional manual Pi job later.

### Dry-run tests

- Write / destructive tools under `dryRun: true` must not touch the filesystem or network.
- Assert orchestrator / providers honor the flag.

### Autonomy in CI

- CI sets `VANTA_AUTONOMY_LEVEL=0` and `VANTA_DRY_RUN=true`.
- No tests that enable autonomy 4 or open-ended loops.
- Budget-enforcement tests (Phase 4) use tiny `maxSteps` / `maxDurationMs`.

### Pi constraints

- Avoid huge fixtures and heavyweight model downloads in default `npm test`.
- Mark optional resource-heavy suites so they can run on-device selectively.
- Prefer deterministic fakes for embeddings / long-term memory until Phase 5.

## Commands

```bash
npm install
npm test            # hermetic: mocked Ollama HTTP + in-repo MCP server; no network
npm run typecheck   # src + tests
VANTA_LIVE_OLLAMA=1 VANTA_MODEL_NAME=llama3.2 npm run test:live   # optional, real Ollama
```

## Phase 2 test map (ADR-014 matrix, expanded per D10)

All task tests are hermetic: temp data dir, `FakeClock`, scripted model, fake native executors or in-memory MCP, no network. The only real timers are the orchestrator's 20 ms tool timeouts in T11/T26.

| Case | Test (file › name) |
|---|---|
| T1 allowed transitions | `tasks/state-machine.test.ts` › *T1 every allowed transition…* |
| T2 forbidden transitions (BLOCKED has no exits) | `tasks/state-machine.test.ts` › *T2 every forbidden pair throws…* |
| T3 persistence round-trip | `tasks/store.test.ts` › *T3 …* |
| T4 atomic snapshot / events are source of truth | `tasks/store.test.ts` › *T4 …* |
| T5 torn tail vs corrupt middle line | `tasks/store.test.ts` › *T5 …* |
| T6 lockfile | `tasks/store.test.ts` › *T6 …* |
| T7 crash during idempotent tool → PAUSED, explicit resume re-runs | `tasks/recovery.test.ts` › *T7 …* |
| T8 crash during non-idempotent tool → BLOCKED, never re-executed | `tasks/recovery.test.ts` › *T8 …* |
| T9 retry limit + backoff (model UNAVAILABLE) | `tasks/engine.test.ts` › *T9/T24a …* |
| T10 non-retryable: denied / invalid_arguments / tool-reported / MODEL_NOT_FOUND | *T10a …*, *T10b …*, *T24b …* |
| T11 timeout: idempotent retried; non-idempotent → BLOCKED; exception → unknown | *T11a*, *T11b*, *T11c* |
| T12 budgets, one test per limit | *LIMIT-1 attempts per step*, *LIMIT-2 attempts per task*, *LIMIT-3 tool calls per task*, *LIMIT-4a/4b/4c wall clock* |
| T13 cancel reaches model fetch signal and MCP server handler | *T13/T25a …*, *T13/T25b …* |
| T14 cancel during non-idempotent tool → BLOCKED + outcomeUnknown | *T14 … ; T28 …* |
| T15 autonomy 0 → AWAITING_APPROVAL, zero tool calls | *T15 …* |
| T16 resume at autonomy 0 stays AWAITING (0 calls); resume once policy permits proceeds with re-check | *T16a …*, *T16b …*, `recovery.test.ts` › *autonomy 0 resume after crash recovery…* |
| T17 no duplicate execution across crash + resume | `tasks/recovery.test.ts` › *T17 …* |
| T18 multi-step happy path (time server → model) | *T18 …* |
| T19 architecture: tasks/ imports no mcp/providers/ollama/permission values; constructs no allow | `architecture.test.ts` › *T19 …* (two tests) |
| T20 pause at step boundary | *T20 …* |
| T21 model step = one call, tools disabled | *T21 …* |
| T22 model output cannot alter steps; proposed tool calls ignored | *T22 …* |
| T23 `$fromStep` output consumed by a later step | *T23 …* |
| T24 model failure classification | *T9/T24a*, *T24b* |
| T25 cancel during idempotent tool / between attempts / idle → CANCELLED | *T13/T25a*, *T13/T25b*, *T25c* |
| T26 idempotency not inferred from risk 0 | *T26 …* |
| T27 `$fromStep` to a later/unknown step rejected; strict, immutable definitions | `tasks/state-machine.test.ts` › *T27 …* |
| T28 BLOCKED cannot be cancelled or resumed | *T14 … ; T28 …* |
| T29 limits from env, clamped, snapshotted at creation | *T29 …* |

### Stage 0 shared security setup tests (P4)

| Item | Test |
|---|---|
| Only `src/security/setup.ts` constructs a Permission Engine (or implements one) or the orchestrator | `architecture.test.ts` › *S0-1* |
| Production code never uses the unsealed `createSecurityCore` | *S0-1b* |
| CLI roots build via the factory (twice: chat + task), displayed autonomy from the snapshot | *S0-2* |
| Factory/snapshot contain no `evaluate` calls or decision literals | *S0-3b* |
| `security/` imports no CLI, `tasks/`, providers, approvals; PE never imports `security/` | *S0-4* |
| No import cycles in `src/` | *S0-4b* |
| `tasks/` only type-imports `tools/`, never `security/` | *S0-5* |
| Permission Engine never references idempotency | *S0-13* |
| Snapshot deep-frozen, copy semantics; PE keeps a defensive copy | `security-setup.test.ts` › *S0-6*, *S0-6b* |
| Setup object frozen, exact members, no function members (no autonomy-raise API); factory never evaluates (spy) | *S0-a*, *S0-b* |
| Displayed autonomy == enforced (snapshot identity); both entry points derive equal snapshots | *S0-9*, *S0-8* |
| Registry sealed; classification and idempotency metadata preserved; unclassified denied | *S0-10*, *S0-11* |
| Dry-run sourced from the snapshot, never bypasses policy | *S0-12* |
| Full ADR-012 parity matrix (1200 cases) + rule spot-checks | *S0-7* |

Mutation checks (2026-10-07): 13 injected violations (a PE or orchestrator constructed outside setup, a rogue `PermissionEngine` implementation, an unfrozen snapshot, no seal, no defensive copy, the factory evaluating, the PE referencing idempotency, autonomy displayed from config, an import cycle, an exposed autonomy setter, a PE rule change, the CLI using `createSecurityCore`) were each caught, then reverted.

### Stage 1 Scoped Approvals data model tests (ADR-017)

| Item | Test |
|---|---|
| `vanta-jcs-v1` canonicalization: ordering, duplicates, `__proto__`, strings, no normalization, surrogates, arrays, numbers (RFC 8785 Appendix B, profile-filtered fixture), -0, non-finite, 2^53 / 2^60 / 1e21, missing vs null, non-JSON types, cycles, limits, determinism | `security/canonicalization.test.ts` › *C-1…C-19* |
| Seeded deterministic property tests (in-repo mulberry32; no fast-check) and differential vs pinned `canonicalize@5.1.0`; 2^60 guard; typed errors | *C-20…C-23* |
| Domain prefixes, tag separation, frozen schema / policy / binding vectors, protocol/version sensitivity | `security/hashing.test.ts` › *H-1…H-7* |
| Policy projection: every relevant field matters, unrelated changes (incl. dry-run) don't, max-risk clamp, native classification default, never calls `evaluate` | `security/policy-fingerprint.test.ts` › *P-1…P-5* |
| Envelope binding: every bound field (taskId, stepId, attempt, tool identity, schema, args, risk, idempotency, policy, provenance, nonce, protocol, version) changes the hash; builder rejections; unrepresentable args not approvable; deep freeze; type-level required fields; nonce | `security/approval-binding.test.ts` › *B-1…B-7* |
| Provenance labels, ordering, `hasSimulatedOrigin`, binding, no `modelGenerated` | `security/provenance.test.ts` › *V-1…V-8* |
| Pure lifecycle table, every pair; terminal states absorbing | `security/approval-lifecycle.test.ts` › *L-1* |
| S0-4 refined (bans `approvals/` imports instead of any `approval` substring); no `src/approvals/`, gateway, or second Permission Engine | `architecture.test.ts` › *S0-4*, *S0-4c* |
| No production `canonicalize` import (incl. side-effect / dynamic); dev-only exact pin; no evaluate / decision / constructors in new modules; allowed imports; no consumer outside `security/`; construction still centralized; no crypto in canonicalization | *A-1…A-6* |

Mutation checks (2026-10-07): 10 injected violations (no surrogate check, no 2^53 check, `localeCompare` key sort, projection field dropped, dry-run added to the projection, `attempt` dropped from the envelope, domain tag changed, `canonicalize` imported in `src/` (static, side-effect and dynamic forms), `parseStrictJson` replaced with `JSON.parse`, envelope not frozen) were each caught, then reverted.

### Stage 2 Scoped Approvals Permission Engine integration tests (ADR-017)

| Item | Test |
|---|---|
| SA-64…SA-71: hard denials win, risk 4 never approvable, ceiling default 2 / clamp 3 / from PE policy only, autonomy immutability, no retries | `security/permission-approval.test.ts` |
| SA-25…SA-36: task/step/attempt identity, binding hash mismatch, expiry boundary (`now >= expiresAt`), non-GRANTED states, autonomy `allow` ignores approval, `risk_exceeds_autonomy` base deny unchanged (D-9) | `security/permission-approval.test.ts` |
| Fail-closed matrix: dry-run, `simulated:*` provenance, `recomputedBindingHash: null`, D-6 checks (TTL ≤ 24 h, 64-hex hash, integer attempt ≥ 1), malformed inputs | `security/permission-approval.test.ts` |
| D-4 orchestrator fail-closed gate: only `allow` executes; `allow_with_approval`, `require_approval`, `deny`, unknown kinds never execute or dispatch | `security/permission-approval.test.ts` |
| 1200-case vendored ADR-012 parity (byte-identical no-approval behavior) + 500 seeded single-field mutation property tests | `security/permission-approval.test.ts` |
| Frozen vectors end-to-end through `buildAuthorizationRequest`, deep-frozen `AuthorizationRequest` & `FrozenToolView` (D-5, D-7), Q6 unrepresentable args/schema, D-8 native classification agreement across orchestrator/projection/metadata | `security/approval-context.test.ts` |
| A-4 refined (D-10: `approval-context.ts` sole Stage 1 consumer); S2-1…S2-7 (no second authority, approval code never returns `PermissionDecision`, orchestrator gate, no tool execution in approval code, no autonomy/ceiling setters, PE imports only `core/types`) | `architecture.test.ts` |

Mutation checks: 13 injected violations (orchestrator fall-through, PE side-effect/value importing `security/`, caller raising ceiling, PE ignoring denylist, risk-4 guard + clamp loosened, expiry `>` vs `>=`, attempt equality dropped, hash check skipped, state accepting PENDING, simulated provenance check dropped, extra Stage 1 consumer, approval module constructing a decision literal, builder returning mutable caller args) were each caught, then reverted.

### Stage 3 Scoped Approvals CLI lifecycle & persistence tests (ADR-017)

| Item | Test |
|---|---|
| SA-37…SA-48 & SA-78: first eligible reach (`PENDING`), `approve` with ≥ 8 hex prefix (no auto-resume, approver identity recorded), prefix mismatch / `< 8` chars refused, `reject`, `revoke`, expiry & explicit `request-approval` with new nonce, lock contention (exit 7), non-`AWAITING_APPROVAL` & `BLOCKED` refused, `cancel` → `REVOKED`, `COMPLETED`/`FAILED` → `INVALIDATED`, dry-run refused | `tasks/approval-lifecycle-cli.test.ts` |
| Risk 4, risk > ceiling, `simulated:*` provenance, forbidden flags (`--all`, `--yes`, `--resume`), `--ttl` validation & clamping, `VANTA_APPROVAL_TTL_MS` & `VANTA_APPROVAL_MAX_RISK` clamps (SA-70) | `tasks/approval-lifecycle-cli.test.ts` |
| Display escaping (`\uXXXX` for control, non-ASCII, and Unicode bidi overrides), strict task JSON parsing (`SA-11`), reducer terminal-state enforcement (`SA-24`) | `tasks/approval-lifecycle-cli.test.ts` |
| S0-5 & A-4 narrowly refined (S3-D2); `S3-1…S3-4` (CLI never constructs decisions/executes tools, `approve` never calls `resume`/`start`, single lifecycle table in `approval-types.ts`, MCP skipped for read/grant/reject/revoke) | `architecture.test.ts` |

Mutation checks: 10 injected violations (`approve` auto-calling `resume()`, `--hash` skipping prefix check, `approve` skipping `withLock`, `approve` allowing `BLOCKED`, `VANTA_APPROVAL_MAX_RISK` clamp loosened to 4, `VANTA_APPROVAL_TTL_MS` unclamped, `engine.ts` importing `security/`, `cli-task.ts` using `JSON.parse`, `escapeForDisplay` unescaped, `cancel()` leaving `GRANTED` active) were each caught, then reverted.

### Stage 4 ADR-014 A4 conformance & Scoped Approvals atomic consumption/execution tests (ADR-017)

| Item | Test |
|---|---|
| ADR-014 A4 conformance: post-dispatch crash, timeout, exception, cancel, and wall-clock abort on idempotent tools → `BLOCKED` (`outcomeUnknown: true`), no retry/replay | `tasks/engine.test.ts`, `tasks/recovery.test.ts`, `tasks/outcome.test.ts` (`OU-10…OU-12`) |
| `SA-49…SA-63`, `SA-82`, `SA-32`, `SA-36`, `SA-84`: atomic `GRANTED → CONSUMED` in `step_dispatched` persisted before execute, double-consume rejected, lock race, disk-full & pre-send failure preserving `GRANTED`, crash before consumption & torn `step_dispatched`, crash/timeout after approved send → `BLOCKED` + unapprovable, Step 9 schema fail before Step 10 consume, `isError` → `FAILED` + `CONSUMED`, lazy expiry, binding mismatch invalidation without auto re-request, policy-now-allows without consuming | `tasks/approval-execution.test.ts` |
| Stage 2 O-4 E2E: deep-frozen canonical `authReq.args` validated by `AjvArgumentValidator` and dispatched over `InMemoryTransport` MCP | `tasks/approval-execution.test.ts` |
| `S4-1…S4-4`: A4 structural conformance in `engine.ts`, orchestrator `allow_with_approval` `onDispatch` gate & Step 9 → Step 10 → Step 11 ordering, Phase 1 `runtime.ts` isolation, `CONSUMED` only in `step_dispatched` via `approvalTransition` | `architecture.test.ts` |

Mutation checks: 10 injected violations (orchestrator allowing `allow_with_approval` without `onDispatch`, `markDispatched` before `validator.validate`, omitting `approvalId` from `step_dispatched`, skipping `approvalTransition` on `CONSUMED`, re-enabling A4 `recover`/`classifyTool` timeout/cancel deviations, passing mutable `resolvedArgs` instead of `frozenArgs`, dropping `S4-D3` pre-dispatch preservation, `engine.ts` importing `src/security/`) were each caught, then reverted.

### Phase 4 Stage 3 CLI `vanta task goal` & `InMemoryTransport` MCP E2E tests (ADR-018 — Phase 4 complete)

| Item | Test |
|---|---|
| Multi-cycle goal completion via real `InMemoryTransport` MCP + `SdkMcpGateway` + `PolicyPermissionEngine` + `ApprovalRequestBuilder` + `parseStrictJson` + §8 `authorization` audit (`model_output:cycle-1-plan`) | `tasks/goal-e2e.test.ts` |
| End-to-end HITL over MCP: `task goal` (exit 3 `AWAITING_APPROVAL`) → `task approve --hash` → `task resume` (exit 0 `COMPLETED`, atomic `GRANTED → CONSUMED`, no re-planning) | `tasks/goal-e2e.test.ts` |
| P4-D4 permission denial feedback + `consecutiveErrors` stop & `(tool, argHash)` stall stop over MCP | `tasks/goal-e2e.test.ts` |
| ADR-014 A4 post-dispatch timeout on idempotent MCP tool → `BLOCKED` (exit 4, `outcomeUnknown: true`), no replay on `resume` | `tasks/goal-e2e.test.ts` |
| `parseGoalCliArgs` strict `clampLoopLimit` clamping (`--max-cycles`, `--max-tokens`) & rejection of forbidden flags (`--yes`, `--auto-approve`, `--unbounded`) | `tasks/goal-e2e.test.ts` |
| `formatTask` `\uXXXX` escaping of Unicode bidi overrides (`\u202e`) and control characters in `goal`, `name`, `stopReason`, `finalAnswer` | `tasks/goal-e2e.test.ts` |
| `P4-7` (`cli.ts` injects `parseStrictJson`, `loopLimits`, `loopModel`, `toolCatalog` into `TaskEngine` and preserves `S3-D6` offline commands) + narrow `A-4` / `S0-2` updates | `architecture.test.ts` |

Mutation checks: 6 injected violations (`--max-cycles` bypassing `clampLoopLimit`, `--max-tokens` bypassing `clampLoopLimit`, `parseGoalCliArgs` allowing `--yes`, `formatTask` printing unescaped `goal`, `cli.ts` omitting `parseStrictJson` from `new TaskEngine(...)`, `cli.ts` connecting MCP unconditionally) were each caught, then reverted.

Totals after Phase 4 Stage 3 (Phase 4 complete): **345 passed, 2 skipped (live Ollama)** across 31 passed test files (1 skipped).

### Phase 4 Stage 2 Bounded Autonomous Execution Loop Engine tests (ADR-018)

| Item | Test |
|---|---|
| Multi-cycle goal completion (`tool_call` → observe → `tool_call` → `finish`) with §8 `authorization` audit & `model_output:<planId>` provenance; graceful `give_up` | `tasks/loop-engine.test.ts` |
| Autonomy 0 HITL: `AWAITING_APPROVAL`, `model_output` envelope provenance, resume-before-approve refused, `approve` + `resume` without re-planning, atomic `GRANTED → CONSUMED` in `step_dispatched`, no duplicate execution | `tasks/loop-engine.test.ts` |
| P4-D4 denial recovery & consecutive-denial stop; `(tool, argHash)` stall/oscillation detection; malformed/forged/duplicate-key planner JSON rejected via `parseStrictJson` | `tasks/loop-engine.test.ts` |
| All hard budgets (`maxCycles`, `maxModelCalls`, `maxToolCalls`, `maxTokens`, `maxDurationMs`, `maxObservationChars` truncation); ADR-014 A4 post-dispatch unknown on idempotent tool → `BLOCKED` (no replay); transitive dry-run taint (`simulated:<planId>`) | `tasks/loop-engine.test.ts` |
| `P4-5`, `P4-6`: `loop-engine.ts` and `engine.ts` keep zero `src/security/` imports, no decisions/unbounded loops/loose `JSON.parse` | `architecture.test.ts` |

Mutation checks: 9 injected violations (skipping `checkLoopBudgets`, skipping `isRepeatedAction`, skipping `$fromStep` provenance synthesis, not incrementing `consecutiveErrors` on denial, omitting `approvalId` on `step_dispatched`, continuing instead of `BLOCKED` on A4 unknown outcome, skipping `pendingTool` resume check, `loop-engine.ts` importing `src/security/`, `while (true)` unbounded loop) were each caught, then reverted.

Totals after Phase 4 Stage 2: **338 passed, 2 skipped (live Ollama)** across 30 passed test files (1 skipped).

### Phase 4 Stage 1 Bounded Autonomous Execution foundation tests (ADR-018)

| Item | Test |
|---|---|
| Strict closed-key `parsePlannerAction` (`tool_call`, `finish`, `give_up`, deep-freeze, duplicate-key rejection via injected `parseStrictJson`, forged approval/budget field rejection, bounds checks) | `tasks/loop-types.test.ts` |
| `LoopLimits` defaults & min/max clamping (`VANTA_LOOP_MAX_*`), `checkLoopBudgets`, `(tool, argHash)` stall detection, conservative token fallback | `tasks/loop-types.test.ts` |
| `GOAL_TRANSITIONS` exhaustive allowed/forbidden pairs (terminal `BLOCKED`, `PLANNING`/`EVALUATING` active only for `mode="goal"`), monotonic `loop_cycle_started`/`loop_usage` reducer, 100% backward-compatible pre-Phase-4 replay | `tasks/loop-types.test.ts` |
| `P4-1…P4-4`: zero `security/`/`mcp/`/`providers/`/`permissions` imports in `loop-types.ts`, no decisions/execution/unbounded loops, Phase 1 `runtime.ts` isolation, no loose `JSON.parse` | `architecture.test.ts` |

Mutation checks: 8 injected violations (`parsePlannerAction` accepting unknown/forged keys, unfrozen `tool_call`, falling back to `JSON.parse`, `clampLoopLimit` dropping max clamp, dropping min clamp, `loop_usage` allowing negative `modelCallsDelta`, `GOAL_TRANSITIONS` allowing `BLOCKED -> PLANNING`, `loop-types.ts` importing `src/security/`) were each caught, then reverted.

Totals after Phase 4 Stage 1: **327 passed, 2 skipped (live Ollama)** across 29 passed test files (1 skipped).

### Stage 5 Provenance hardening & ADR-017 §8 authorization audit tests (ADR-017 complete — 86/86)

| Item | Test |
|---|---|
| `argHash` (`vanta-args-v1\n` domain separation, canonical stability, fail-closed `null` on unrepresentable/undefined args) & `buildAuthorizationAudit` (deep-freeze, `approvalId`/`bindingHash` forced `null` unless `allow_with_approval`) | `tasks/provenance-audit.test.ts` |
| `SA-72`, `SA-73`, `SA-74`, `SA-75`, `SA-76`, `SA-85`: literal, `$fromStep` tool output, model output on risk 2+ tools (explicitly approvable, clearly labeled, bound & invalidated on provenance change), direct + transitive 2-hop & 3-hop dry-run taint across tool and model steps | `tasks/provenance-audit.test.ts` |
| `SA-77`: ADR-017 §8 `authorization` audit block on tool `step_dispatched` & undispatched `step_finished`, zero raw args / zero duplicated approver identity, `events.jsonl` join on `approvalId` to `approval_granted`, `task status` escaped `auth:` line, flat `task.authorization` logger emission without `logger.ts` redaction, pre-Stage-5 log replay | `tasks/provenance-audit.test.ts` |
| `SA-80` (Phase 1 `runTurn` ignores task approvals) & `SA-81` (forged approval JSON in model output has zero effect) | `tasks/provenance-audit.test.ts` |
| `A-4` narrow update (`audit.ts` consumed only by `cli.ts`) + `S5-1…S5-4` (`audit.ts` pure/decision-free, transitive `isStepTaintedBySimulation`, flat logger keys without `authorization`/`args`, `engine.ts` zero `security/` imports) | `architecture.test.ts` |

Mutation checks: 11 injected violations (`isStepTaintedBySimulation` ignoring `usedSimulatedInput`, `usesSimulatedInput` returning `false` for model steps, `argHash` omitting `"vanta-args-v1\n"`, `audit.ts` leaking raw `args`, `audit.ts` setting `approvalId` on `allow`, `audit.ts` returning unfrozen record, `engine.ts` omitting `authorization` on `step_dispatched`, `engine.ts` omitting `authorization` on undispatched `step_finished`, logger nesting under `"authorization"`, `engine.ts` importing `src/security/audit.js`, `audit.ts` constructing a `PermissionDecision`) were each caught, then reverted.

Totals after Stage 5: **313 passed, 2 skipped (live Ollama)** across 28 passed test files (1 skipped).

### Phase 2.1 hardening tests (ADR-015)

| Item | Test (`tasks/hardening.test.ts`) |
|---|---|
| C1 torn final line → resume trims under lock, `log_tail_repaired`, reload succeeds | *C1-1* |
| C1 newline-terminated unparsable final line trimmed | *C1-2* |
| C1 mid-log corruption still a hard failure, file untouched, no execution | *C1-3* |
| C1 short writes (append, snapshot) are errors; the next owner trims the fragment | *C1-4* |
| C1 trimming only under the lock (reads and refused locks never modify) | *C1-5* |
| P5 model-step logs carry taskId/stepId/attempt across retries | *P5-1* |
| P5 log context is log-only | *P5-2* |
| P6 simulated step/task/consumer marked, nothing executed, shown in status, persisted | *P6-1* |
| P6 real execution carries no marker | *P6-2* |
| C2 | wording only; existing tests unchanged in meaning (smoke-test title updated) |

Mutation checks (temporarily applied, then reverted), and the tests that failed:

| Change | Failing tests |
|---|---|
| C1 trim disabled | C1-1, C1-2, C1-4 |
| Short-write check disabled | C1-4 |
| P6 marker removed | P6-1 |
| P5 context dropped | P5-1 |

Totals after Phase 2.1: **127 passed, 2 skipped**.

### Addendum tests (2026-10-07)

| Case | Test |
|---|---|
| Pause request applied at a boundary; in-flight tool not aborted, its result recorded; PAUSED persisted; resume continues | `tasks/pause.test.ts` › *PAUSE-1* |
| Pause of a non-running task (stale lock) → reclaim + direct PAUSED; no-op when already PAUSED | *PAUSE-2* |
| Non-running task with a dispatched non-idempotent step → BLOCKED | *PAUSE-3* |
| Invalid-state pause rejected (CREATED, AWAITING_APPROVAL, COMPLETED, BLOCKED) | *PAUSE-4* |
| Leftover request does not pause the next run | *PAUSE-5* |
| CLI exit codes (requested 0, invalid 6, locked 7) | *PAUSE-CLI* |
| Active owner refused / dead pid reclaimed / PID reuse reclaimed | `tasks/lock.test.ts` › *LOCK-1*, *LOCK-2*, *LOCK-3* |
| Different host refused / EPERM-unknown refused / age alone not stale / unknown start time refused / legacy content refused | *LOCK-4* … *LOCK-7* |
| Release only own lock / two-reclaimer race / takeover audited / system probes | *LOCK-8* … *LOCK-11* |
| invalid_arguments, denied, approval_required are known (not unknown) | `tasks/outcome.test.ts` › *OU-1*, *OU-2* |
| Pre-dispatch MCP failure (server not connected) is known | *OU-3* |
| Timeout after dispatch → BLOCKED + outcomeUnknown | *OU-4* |
| Transport drop after the request was sent → BLOCKED + outcomeUnknown | *OU-5* |
| MCP isError response → known FAILED | *OU-6* |
| Crash after intent, before dispatch → recoverable | *OU-7* |
| Crash after dispatch → BLOCKED, 0 re-executions | *OU-8* |
| Dispatch checkpoint failure → tool never called (invariant: no durable 'sent' checkpoint → no request) | *OU-9* |
| Crash right after the 'sent' checkpoint: checkpoint persisted (real run) → crash before result → BLOCKED + outcomeUnknown → never re-run (call count unchanged across repeated resumes) | `tasks/recovery.test.ts` › *T8 …*; also `tasks/outcome.test.ts` › *OU-8* (synthetic log) |

Mutation checks (each change temporarily applied, then reverted), and the tests that failed:

| Change | Failing tests |
|---|---|
| Classification ignores dispatch | OU-3, OU-9 |
| Gateway stops reporting dispatch | OU-3 |
| Recovery ignores dispatch | OU-7 |
| Pause request ignored | PAUSE-1, PAUSE-CLI |
| Unknown liveness treated as stale | LOCK-5 |
| No hostname check | LOCK-4 |
| No reclaim verification | LOCK-9 |

Totals: **118 passed, 2 skipped (live Ollama)**, up from 92 + 2 before the addendum.

Earlier Phase 2 totals: 92 passed, 2 skipped. Phase 1 was 51 passed, 2 skipped; 41 tests were added. The Phase 1 tests are unchanged except `smoke.test.ts`, whose phase indicator now reads 2.

## Phase 1 test map

| Required case | Test (file › name) |
|---|---|
| 1. Successful local model interaction | `ollama-provider.test.ts` › *sends the expected /api/chat request and normalizes the reply* (plus tool-call parsing, history serialization, error normalization, timeout) |
| 2. MCP tool discovery | `mcp-discovery.test.ts` › *enumerates in-repo server tools into the registry with schema + risk (in-memory transport)*; *spawns the in-repo server over stdio and discovers get_time*; *assigns LEVEL 4 to MCP tools without a local classification* |
| 3. Authorized tool execution (explicit elevation) | `runtime-tools.test.ts` › *[3] authorized tool execution…*; *[3b] full slice through OllamaProvider wire format* |
| 4. Denied / unauthorized | `runtime-tools.test.ts` › *[4] denied tool: not on allowlist…*; *[4b] unclassified MCP tool → DENIED*; *[4c] … unknown tool name is DENIED* |
| 5. Malformed arguments | `runtime-tools.test.ts` › *[5] malformed tool arguments…* (wrong type and non-object args) |
| 6. Tool failure handling | `runtime-tools.test.ts` › *[6] … MCP isError*, *tool handler throws inside MCP server*, *executor throws (native)*, *timeout* |
| Core independent of Ollama | `architecture.test.ts` (import boundaries) + `runtime-tools.test.ts` › *[A] plain model response… (fake provider)* |
| Bounded round | `runtime-tools.test.ts` › *enforces the hard cap…* |

### Owner permission policy tests (ADR-012 rev. 2026-10-07): `tests/permission-policy.test.ts`

| Owner requirement | Test |
|---|---|
| P1. Autonomy 0 + risk-0 `get_time` → APPROVAL_REQUIRED, not executed | *[P1] autonomy 0 + risk-0 get_time → APPROVAL_REQUIRED (AWAITING_APPROVAL), NOT executed, fed back to model* |
| P2. Explicit elevation (autonomy 1) → `get_time` executes | *[P2] explicitly elevated autonomy 1 → risk-0 get_time executes* |
| P3. Risk above autonomy → DENIED | *[P3] risk above autonomy (write_file risk 2 at autonomy 1) → DENIED, NOT executed* |
| P4. Unknown/unclassified → DENIED, incl. elevated | *[P4] … autonomy 0 / 1 / 4: unknown name and unclassified MCP tool are denied, never executed* |
| P5. Permission before execution | *[P5] allowed call: permission evaluated and recorded, THEN executor invoked*; *approval-required / denied calls: … executor has ZERO calls*; *permission precedes schema validation…* |

The full decision table is covered in `tests/permissions.test.ts`. [P5] also pins the documented pipeline ordering (ADR-012 addendum): at autonomy 0, malformed arguments return `approval_required` because validation only runs after authorization.

**Elevation in tests:** the shared harness defaults to autonomy 0, the same as production. Tests that need a tool to execute pass `{ policy: { autonomyLevel: 1 } }` explicitly, with a comment. Production defaults are never changed to make tests pass.

Test-only MCP fixtures (`tests/fixtures/faulty-server.ts`) supply deliberately failing and slow tools. They are never shipped in `src/`.

## Future

- Coverage gates on `permissions.ts` / `registry.ts` once implementation thickens.
- Contract tests for MCP JSON-RPC shapes against the official SDK.

### MCP Stage M1 config loader tests (ADR-019)

| Check | Test file |
|---|---|
| Valid load, built-in `vanta-time` default when unset, set-but-missing/empty/invalid fails (no fallback) | `mcp/config.test.ts` |
| 64 KiB boundary (exactly 65,536 bytes accepted, +1 rejected), invalid UTF-8 rejected | `mcp/config.test.ts` |
| Duplicate keys rejected (`parseStrictJson`); unknown keys rejected at top/server/tool level; wrong version; non-stdio transport | `mcp/config.test.ts` |
| Group/world-writable (`0o620`, `0o602`, `0o666`, `0o660`, `0o622`), symlink, and directory rejected | `mcp/config.test.ts` |
| Risk bounds 0–4 (rejects -1, 5, 1.5, strings), `idempotent` defaults false, `__proto__` tool name is data | `mcp/config.test.ts` |
| Cross-server declared tool-name collision, duplicate ids, >8 servers rejected | `mcp/config.test.ts` |
| Dangerous `envPassthrough` names rejected; literal `env` maps and inline secret fields rejected | `mcp/config.test.ts` |
| Deep-frozen result; architecture guards `M1-1`…`M1-4` | `mcp/config.test.ts`, `architecture.test.ts` |

Totals after MCP Stage M1: **370 passed, 2 skipped (live Ollama)** across 32 passed test files (1 skipped).

### MCP Stage M2 CLI wiring tests (ADR-019)

| Check | Test file |
|---|---|
| Unset `VANTA_MCP_CONFIG` wires built-in `vanta-time` (`get_time` risk 0, idempotent) | `mcp/cli-mcp-wiring.test.ts` |
| Local `tools` map authoritative; `readOnlyHint` cannot classify; unlisted tool denied `unclassified_tool` | `mcp/cli-mcp-wiring.test.ts` |
| Non-representable schema on a listed tool → unclassified | `mcp/cli-mcp-wiring.test.ts` |
| `envPassthrough` forwards only listed names; child never sees unlisted parent vars or `VANTA_*` | `mcp/cli-mcp-wiring.test.ts` |
| Required server failure fails startup; optional failure warns and registers nothing; missing passthrough var same rule | `mcp/cli-mcp-wiring.test.ts` |
| Runtime bare tool-name collision across servers fails before seal; disabled servers not started | `mcp/cli-mcp-wiring.test.ts` |
| CLI: invalid/missing config exits 1 without fallback; `task status`/`task approvals`/`--no-tools` ignore a broken config (S3-D6) | `mcp/cli-mcp-wiring.test.ts` |
| Architecture guards `M2-1`…`M2-3` | `architecture.test.ts` |

### MCP Stage M3 lifecycle & hygiene tests (ADR-019)

| Check | Test file |
|---|---|
| `startupTimeoutMs` kills a hung required child and fails startup; optional hung server skipped with no leaked child | `mcp/lifecycle-hygiene.test.ts` |
| `callTimeoutMs` ends a hung call as an error/timeout, not retried | `mcp/lifecycle-hygiene.test.ts` |
| At most 1 in-flight call per server (concurrency recorded by fixture = 1) | `mcp/lifecycle-hygiene.test.ts` |
| 16-page cap (17 pages rejected, 16 accepted); cursor loop rejected | `mcp/lifecycle-hygiene.test.ts` |
| 256 total tools across servers (257 rejected, 256 accepted) | `mcp/lifecycle-hygiene.test.ts` |
| 64 KiB output truncation deterministic and within cap; oversized structured content dropped | `mcp/lifecycle-hygiene.test.ts` |
| Child stderr piped and counted, content never logged | `mcp/lifecycle-hygiene.test.ts` |
| Exit hook idempotent/removable; kills children on parent exit; `close()` kills SIGTERM-ignoring children | `mcp/lifecycle-hygiene.test.ts` |
| Architecture guards `M3-1`…`M3-5` | `architecture.test.ts` |

### MCP Stage M4 approval-invalidation E2E tests (ADR-019)

| Scenario | File |
|---|---|
| Happy path, static and goal mode: risk-2 configured stdio tool pauses, CLI-equivalent grant, resume executes once, `GRANTED → CONSUMED`, §8 audit | `mcp/approval-invalidation-e2e.test.ts` |
| Schema drift (`schemaHash`) between grant and resume, static and goal mode: invalidated, not invoked, not consumed | `mcp/approval-invalidation-e2e.test.ts` |
| Local `tools` map `riskLevel` 2 → 3 or `idempotent` change (`policyHash`): invalidated, not invoked | `mcp/approval-invalidation-e2e.test.ts` |
| `approvalMaxRisk` 2 → 3 (`policyHash` only): invalidated, not invoked | `mcp/approval-invalidation-e2e.test.ts` |
| Server `id` change: invalidated, not invoked | `mcp/approval-invalidation-e2e.test.ts` |
| Tool removed from local `tools` map: unclassified (annotation ignored), denied, not invoked | `mcp/approval-invalidation-e2e.test.ts` |
| Global deny-list addition: hard denial wins over granted approval | `mcp/approval-invalidation-e2e.test.ts` |
| Hung `tools/list` discovery: aborted within `startupTimeoutMs`, child killed (required fails, optional skipped) | `mcp/approval-invalidation-e2e.test.ts` |
| Post-dispatch `callTimeoutMs` on idempotent tool: `BLOCKED`, `outcomeUnknown`, never replayed (ADR-014 A4) | `mcp/approval-invalidation-e2e.test.ts` |

Totals after MCP Stage M4: **416 passed, 2 skipped (live Ollama)** across 35 passed test files (1 skipped).

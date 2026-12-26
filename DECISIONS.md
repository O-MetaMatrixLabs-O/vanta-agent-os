# Architecture Decision Records

Format: short ADR entries. Status values: **Proposed** | **Accepted** | **Superseded** | **Rejected**.

---

## ADR-001: Repository name and visibility

- **Date:** 2026-10-06
- **Status:** Accepted
- **Decision:** Repository name `vanta-agent-os` under `O-MetaMatrixLabs-O`; visibility **PRIVATE**.
- **Rationale:** Codename matches product direction; private keeps experimental work and any future local configs out of public view.
- **Consequences:** Do not change visibility without explicit owner action. Clone/push use authenticated `gh` / git credentials.

---

## ADR-002: License Apache-2.0

- **Date:** 2026-10-06
- **Status:** Accepted
- **Decision:** Apache License 2.0 with Copyright 2026 MetaMatrix Labs LLC.
- **Rationale:** Permissive, patent grant, common in infrastructure / agent tooling. Alternative licenses can be considered later and documented in DEVELOPMENT.md if preferred.
- **Consequences:** All contributions assumed under Apache-2.0 unless otherwise stated.

---

## ADR-003: Language / runtime for Phase 1 skeleton

- **Date:** 2026-10-06
- **Status:** Accepted — owner (Matthew Marinelli) approved 2026-10-06
- **Decision:** **TypeScript on Node.js 20+** (scaffold uses `engines.node >= 20`, npm, Vitest). Package name `@metamatrix/vanta-agent-os`.
- **Rationale:**
  - Primary target is Raspberry Pi 5 + Ollama + **MCP-native** tooling.
  - Official MCP **TypeScript SDK v2** is mature and actively maintained (`@modelcontextprotocol/client` / `@modelcontextprotocol/server`, Node 20+, ESM-first, large install base).
  - Strong typing helps keep Permission Engine, Tool Registry, and Task lifecycle boundaries explicit as the system grows — reducing monolith risk.
  - Node runs adequately on Pi 5 class hardware for a local agent host; Ollama remains a separate process over HTTP.
  - Python 3.12+ remains a viable alternative (excellent ML/ops ecosystem) but MCP client maturity and typed boundary enforcement currently favor TypeScript for this MCP-first core.
- **Scaffold note:** Phase 0 code was scaffolded in TypeScript while this ADR was Proposed; the owner accepted it before Phase 1 began.
- **Consequences:** Phase 1 implements `ModelProvider` and MCP gateway against the TS interfaces. Switching later costs a port of stubs/tests.

---

## ADR-004: MCP as first-class tool boundary

- **Date:** 2026-10-06
- **Status:** Accepted
- **Decision:** External and many extensible tools are reached through an MCP Gateway; native tools remain possible but share the same registry / permission path.
- **Rationale:** MCP is the ecosystem standard for tool servers; keeps Agent Core free of per-integration protocol code.
- **Consequences:** Phase 1 includes one real MCP tool path; Tool Orchestrator must treat MCP and native uniformly after permission checks.

---

## ADR-005: Permission Engine owns authorization

- **Date:** 2026-10-06
- **Status:** Accepted
- **Decision:** The model proposes tool calls; the **Permission Engine** authorizes. The model never self-authorizes.
- **Rationale:** Bounded autonomy and HITL require a hard security boundary independent of model output.
- **Consequences:** Orchestrator always calls Permission Engine first; tests must cover deny / require_approval paths; autonomy levels only widen auto-approval, they do not remove the engine.

---

## ADR-006: Phase discipline; no silent scope promotion

- **Date:** 2026-10-06
- **Status:** Accepted
- **Decision:** Items in `AGENT_IDEAS.md` stay `PROPOSED` until owner decision. They do not silently enter the active phase, TODO, or implementation.
- **Rationale:** Prevents monolith / scope creep; keeps Phase 0–10 roadmap trustworthy.
- **Consequences:** PRs that implement undeclared ideas should be rejected or converted to proposal entries first.

---

## ADR-007: Ollama via HTTP API behind ModelProvider

- **Date:** 2026-10-06
- **Status:** Accepted (Phase 1 implementation decision; owner reviews via PR)
- **Decision:** The first provider, `OllamaProvider` (`src/model/providers/ollama.ts`), calls Ollama's `POST /api/chat` with `stream: false` and the optional `tools` array. Base URL and model come from `VANTA_MODEL_ENDPOINT` / `VANTA_MODEL_NAME`. `fetch` is injected so tests need no live Ollama. All transport and HTTP failures are normalized to `ModelError` codes (`UNAVAILABLE`, `TIMEOUT`, `MODEL_NOT_FOUND`, `UNSUPPORTED`, `CONTEXT_OVERFLOW`, `HTTP_ERROR`, `INVALID_RESPONSE`).
- **Rationale:** HTTP is Ollama's stable public interface. Using it directly avoids a client-library dependency and keeps every Ollama detail in one file.
- **Consequences:** Only the composition roots (`src/cli.ts`, plus the `src/index.ts` re-export) reference the provider. `tests/architecture.test.ts` fails if core, tools, or MCP code imports it. Streaming is not implemented yet (`capabilities().streaming = false`).

---

## ADR-008: MCP SDK choice, version pin, and stdio transport

- **Date:** 2026-10-06
- **Status:** Accepted (Phase 1 implementation decision; owner reviews via PR)
- **Decision:** Use the official `@modelcontextprotocol/sdk` at exact version **1.32.1** (Node ≥18, so it works on Node 20). Servers are spawned over **stdio**. The gateway also takes an injected transport (`kind: "custom"`), so tests can use the SDK's `InMemoryTransport`.
- **Rationale:** The owner named this package, and it is the stable v1 line with a well-known API. The SDK also publishes a v2 line as split packages (`@modelcontextprotocol/client` / `server`, Node ≥20). Migrating to v2 is tracked as IDEA-004 rather than done now. Stdio keeps everything local: no ports and no auth surface.
- **Consequences:** Spawned servers get the SDK's minimal default environment, so secrets in the parent environment are not inherited. Moving to v2 later is a contained change in `src/mcp/`.

---

## ADR-009: In-repo read-only MCP server as the first tool

- **Date:** 2026-10-06
- **Status:** Accepted (Phase 1 implementation decision; owner reviews via PR)
- **Decision:** Ship one tiny MCP server in `src/mcp/servers/` that exposes a single tool, `get_time` (optional IANA `timezone`). It is classified as **risk LEVEL 0**.
- **Rationale:** The tool reads only the system clock: no filesystem, network, environment, or credentials. Because the server lives in the repo, tests stay hermetic and Pi setup has no external dependency. An invalid timezone produces a natural MCP `isError` path to test.
- **Consequences:** The server's `readOnlyHint` annotation is informational only. The risk level comes from local config (`timeServerStdioConfig().toolRisk`). Third-party servers are not connected in Phase 1.

---

## ADR-010: JSON Schema argument validation with ajv

- **Date:** 2026-10-06
- **Status:** Accepted (Phase 1 implementation decision; owner reviews via PR)
- **Decision:** Validate model-proposed tool arguments against the tool's JSON Schema (the MCP `inputSchema`) using **ajv 8.20.0** plus **ajv-formats 3.0.1** (draft-07 by default, 2020-12 when the schema declares it). Validation happens in the orchestrator **after** the permission check and **before** execution. (The original version put validation first; ADR-012 rev. 2026-10-07 moved it after the permission check.)
- **Rationale:** ajv is the de facto JSON Schema validator and is already a transitive dependency of the MCP SDK. Validating before execution means malformed calls never reach a tool.
- **Consequences:** Non-object arguments and schema violations return `status: "invalid_arguments"` with readable `validationErrors`. Those errors go back to the model instead of crashing the runtime. A schema that fails to compile also fails closed.

---

## ADR-011: Phase 1 bounded tool round (hard cap)

- **Date:** 2026-10-06
- **Status:** Accepted (Phase 1 implementation decision; owner reviews via PR)
- **Decision:** Each user turn makes at most **2 model calls** and **3 tool calls** (`MAX_TOOL_CALLS_HARD_CAP = 3`; `VANTA_MAX_TOOL_CALLS` can lower it but not raise it). Call #1 advertises tools. If the model proposes calls, the first 3 run through the orchestrator and any extras are recorded as `skipped`. Call #2 is sent **without tools** and produces the final answer. Tool calls proposed in call #2 are ignored and logged.
- **Rationale:** Matches the owner's Phase 1 scope (a single tool round, no open loop). The autonomous loop with budgets belongs to Phase 4.
- **Consequences:** Multi-step tool chains are impossible by design until Phase 4.

---

## ADR-012: Permission default policy and autonomy semantics

- **Date:** 2026-10-06 (original); **revised 2026-10-07** per owner (Matthew Marinelli)
- **Status:** Accepted (revised). The original 2026-10-06 version was **rejected by the owner** and is superseded; see the history note below.
- **Decision:** **Risk level** (what a tool can do: LEVEL 0 = read-only / non-destructive … LEVEL 4 = high-impact) and **autonomy level** (how much may run without a human) are **separate concepts**. A risk-0 tool is never authorized just because it is risk 0. A model request never authorizes anything. `PolicyPermissionEngine` is the authoritative boundary and evaluates deterministically, first match wins:

  | # | Condition | Decision | Rule id |
  |---|-----------|----------|---------|
  | 1 | Tool name not in registry | **DENY** | `unknown_tool` |
  | 2 | Tool on `VANTA_TOOL_DENYLIST` | **DENY** | `denylist` |
  | 3 | `VANTA_TOOL_ALLOWLIST` set and tool not on it | **DENY** | `not_in_allowlist` |
  | 4 | No local risk classification (or invalid risk) | **DENY**, at every autonomy level incl. 4 | `unclassified_tool` |
  | 5 | Autonomy 0 | **REQUIRE_APPROVAL**, for every tool regardless of risk | `manual_confirmation_required` |
  | 6 | Autonomy N ≥ 1 and risk ≤ N | **ALLOW** | `risk_within_autonomy` |
  | 7 | Autonomy N ≥ 1 and risk > N | **DENY** | `risk_exceeds_autonomy` |

  - Phase 1 has **no interactive approval mechanism** (proposed as IDEA-005). A `require_approval` decision therefore returns tool status `approval_required`, with task-state equivalent `AWAITING_APPROVAL`. The tool is **not executed**, the structured result is fed back to the model, and the CLI prints an explicit notice. The turn does not crash.
  - Risk > N is **DENIED** rather than approval-required. The owner's test list calls for "denied", and Phase 1 has no approval path at any level, so "denied" is the honest description. When an approval channel exists, this rule may become approval-required through a new ADR.
  - Unclassified tools are denied by an **explicit rule**, not by relying on the LEVEL 4 placeholder. MCP tools without a local `toolRisk` entry are registered with `riskClassified: false` (placeholder risk 4). Native tools registered in code count as classified, because their risk is set explicitly at registration.
  - The default stays **`VANTA_AUTONOMY_LEVEL=0`**. Running `get_time` requires explicit elevation (e.g. `VANTA_AUTONOMY_LEVEL=1`), which is allowed because risk 0 ≤ 1.
  - **Pipeline order:** the orchestrator runs **permission → argument validation → execute**. Authorization is decided before anything touches the tool, unknown names are judged by the engine, and schema feedback is only given for calls that are actually authorized. This changes the ordering stated in ADR-010.
  - Dry-run never bypasses policy.
- **Rationale:** Implements ADR-005 the way the owner specified. At the secure default, nothing runs without a human.
- **Consequences:** Tests that need a tool to execute set autonomy 1 explicitly in the test, with a comment. Production defaults are unchanged. `tests/permission-policy.test.ts` (P1–P5) and `tests/permissions.test.ts` pin this behavior.
- **Addendum, Pipeline ordering (clarified 2026-10-07, owner-approved):** `DefaultToolOrchestrator.invoke` processes every proposed call in this fixed order:
  1. **Tool identification**: look up the proposed name in the registry. Unknown names continue to step 2 as `registered: false`.
  2. **Permission/risk evaluation**: the Permission Engine evaluates registration, deny/allow lists, local risk classification, and autonomy level.
  3. **Authorization decision**: `deny` → status `denied`; `require_approval` → status `approval_required` (task-state equivalent `AWAITING_APPROVAL`); only `allow` continues.
  4. **Argument/schema validation**: ajv against the tool's JSON Schema; a failure returns status `invalid_arguments` with `validationErrors`.
  5. **Tool execution**: with a timeout (or `dry_run_simulated` for allowed tools with risk > 0 in dry-run), then normalization to `success` / `tool_error` / `timeout`.

  The ordering is **intentional**. Vanta must never validate and then execute a tool request just because its arguments are syntactically valid. Authorization is the gate, and validation only happens for authorized calls. **Consequence:** at autonomy 0, an otherwise malformed request returns `approval_required`, not `invalid_arguments`, because validation never runs until authorization is granted. The decision `require_approval` maps to status `approval_required`; the validation failure maps to `invalid_arguments`. Test [P5] *permission precedes schema validation…* pins this behavior.
- **History (superseded 2026-10-06 version):** "autonomy N auto-allows risk ≤ N; autonomy 0 auto-allows risk-0 tools; risk > N → require_approval; validation before permission." The owner rejected it on 2026-10-07 because it conflated risk with autonomy and let risk-0 tools run autonomously at the default level.

---

## ADR-013: Dev/test tooling versions

- **Date:** 2026-10-06
- **Status:** Accepted (Phase 1 implementation decision; owner reviews via PR)
- **Decision:** Upgrade Vitest from 2.x to **4.1.11**. Vitest 5 requires Node ≥22.12, while 4.x supports Node 20, and the upgrade clears the critical/high `npm audit` findings from the vitest 2 dependency tree. Run the CLI from source with **tsx 4.23.15**. Pin all runtime dependencies exactly.
- **Rationale:** Keep the Node 20 baseline (Pi OS / Termux friendly) with a clean audit.
- **Consequences:** `npm audit` reports 0 vulnerabilities as of 2026-10-06. Debian's patched npm 9.2 has an arborist bug (`Cannot read properties of null (reading 'edgesOut')`) when adding these packages; use npm ≥10 (e.g. `npx npm@10 install`) to modify dependencies. A plain `npm ci` from the lockfile is unaffected.

---

## ADR-014: Phase 2 (Task Engine), smallest viable bounded multi-step execution

- **Date:** 2026-10-07
- **Status:** **Accepted 2026-10-07** by the owner, with binding decisions D1–D10 (recorded in the full ADR). Implemented on branch `phase-2-task-engine`.
- **Full text:** [docs/adr/ADR-014-task-engine.md](./docs/adr/ADR-014-task-engine.md)
- **Owner decisions (summary):**
  - D1: roadmap renumbered. Old 1 + old 2 (Tool System) → new Phase 1. Old 3 (Task Engine) → new Phase 2. The number 3 is retired; 4–10 are unchanged.
  - D2: raising autonomy is **not** approval. `resume` continues only if the current policy permits the pending step; otherwise the task stays AWAITING_APPROVAL with no execution.
  - D3: a model step is exactly one bounded model call with tools disabled; its output is consumable via `{"$fromStep": id}`. It never generates or modifies steps.
  - D4: configurable limits. Defaults: 2 attempts per step, 10 attempts per task, 10 tool calls per task, 10-minute wall clock.
  - D5: an interrupted step on a non-explicitly-idempotent tool sets the task to **BLOCKED** with `outcomeUnknown: true`; it is never success, retried, or re-executed. CANCELLED means a clean stop.
  - D6: idempotency must be declared explicitly and is never inferred from risk.
  - D7: JSON task files; data under `VANTA_DATA_DIR/tasks`; retention deferred.
  - D8: additive type changes only; ADR-012 behavior unchanged.
  - D9: binding scope boundary.
  - D10: expanded test matrix.
- **Summary:**
  - **States:** reuse the existing `TaskStatus` values with no enum changes. CREATED (queued), EXECUTING (running), PAUSED, AWAITING_APPROVAL, BLOCKED (needs owner), and the terminal states COMPLETED / FAILED / CANCELLED. PLANNING is deferred to Phase 4; OBSERVING and EVALUATING merge into EXECUTING; RETRYING becomes a step attempt counter. The transition table is explicit, and every other pair is forbidden.
  - **Persistence:** append-only `events.jsonl` (fsync per event) is the source of truth, with a derived atomic `task.json` snapshot under `VANTA_DATA_DIR/tasks/<id>/`. No database. Single writer, enforced with an `O_EXCL` lockfile.
  - **Execution:** sequential, explicit step list supplied at creation (`tool` and minimal `model` steps; model steps run with tools disabled). Every tool step goes through `ToolOrchestrator`, then the Permission Engine. The engine has no MCP access and cannot construct allow decisions. Model-driven planning is deferred to Phase 4.
  - **Retry:** only model transport errors and timeouts of idempotent tools are retried. `denied`, `approval_required`, `invalid_arguments`, `tool_error`, and the non-transient model errors are never retried. Per-step, per-task, tool-call, and wall-clock budgets apply. No loops.
  - **Cancellation:** cooperative `AbortSignal` from engine → runtime/model fetch and engine → orchestrator → MCP SDK request. Needs a new `ToolInvocationRequest.signal`. An in-flight non-idempotent step is recorded as OUTCOME_UNKNOWN, never success.
  - **Recovery:** an intent checkpoint is written before each attempt and a result checkpoint after it. On boot, nothing auto-resumes. An open intent on an explicitly idempotent step pauses the task; an open intent on any other step blocks it. Permission is re-evaluated on every attempt and after recovery.
  - **Autonomy:** ADR-012 is unchanged. At autonomy 0, a tool step stops the task in AWAITING_APPROVAL with zero executor calls. No approval mechanism is added (IDEA-005; IDEA-008 proposed).
- **Open questions:** all resolved by D1–D10.

---

### ADR-015 — Phase 2.1 Task Engine hardening

- **Status:** Accepted 2026-10-07; implemented on branch `phase-2.1-task-engine-hardening`.
- **Full text:** [docs/adr/ADR-015-task-engine-hardening.md](./docs/adr/ADR-015-task-engine-hardening.md)
- **Decisions:**
  - **C1:** trim only an unfinished final event-log line, under the lock, and record `log_tail_repaired`. Short writes are errors. Mid-log corruption stays fatal.
  - **C2:** wording only; changing autonomy is configuration, not approval.
  - **P5:** model-step logs carry `taskId`/`stepId`/`attempt`.
  - **P6:** dry-run steps are marked `simulated` on the task and step and shown in status. Consumers of simulated outputs are marked, not refused.
- No authority or autonomy change.

---

### ADR-016 — Architectural direction: scoped approvals, provenance, audit

- **Status:** **Accepted in principle 2026-10-07 — design direction, NOT implemented.**
- **Full text:** [docs/adr/ADR-016-architectural-direction-approvals-provenance.md](./docs/adr/ADR-016-architectural-direction-approvals-provenance.md)
- **Summary:**
  - Risk, Autonomy, Approval and Provenance are separate concepts. Raising autonomy never implicitly raises authority.
  - The next capability is **Scoped Approvals**, bound to task ID, step ID, tool, argument hash and policy context. Any change to the action invalidates the approval.
  - P1 (general data/argument provenance, conservative initial policy) and P2 (authorization audit) are approved in principle.
  - P3 (redaction) is deferred: credentials should never enter task state or model context.
  - P4 (shared setup) is required before MCP configuration or a Gateway.


---

### ADR-017 — Scoped Approvals (Revision 3): **Proposed; accepted in principle 2026-10-07; implementation NOT authorized.** [docs/adr/ADR-017-scoped-approvals.md](./docs/adr/ADR-017-scoped-approvals.md)

---

### Stage 0 — Shared security setup (P4 / IDEA-019): **Approved for implementation by owner 2026-10-07; PR pending owner review.** Single construction path `src/security/setup.ts` per the Stage 0 design (Q1–Q6 as recommended). No authorization-rule change.

### Stage 1 — Scoped Approvals data model + canonicalization: **Approved for implementation by owner 2026-10-07; PR pending owner review.** Owner decisions:
- **Q1:** types + pure lifecycle transition table only; no event persistence, logging, or engine integration. "Stage 1 defines the approval event/types semantics necessary for the model, but does not implement durable approval event persistence. Durable event recording belongs to the later stage that introduces approval persistence/consumption."
- **Q2:** `parseStrictJson` implemented but not wired into task loading.
- **Q3:** approval types live in `src/security/approval-types.ts`. S0-4 is refined to ban an independent `src/approvals/` (and any second Permission Engine / authority / gateway); it is otherwise not weakened.
- **Q4:** no `src/index.ts` changes.
- **Q5:** in-repo seeded deterministic generator; no fast-check.
- **Q6:** arguments that cannot be canonically represented make the action not approvable; no canonicalization weakening; normal authorization unaffected.
- **Q7:** tool identity read from the sealed registry `ToolDefinition`; no Stage 0 changes.

### Stage 2 — Scoped Approvals Permission Engine integration: **Approved for implementation by owner (D-1…D-10); PR pending owner review.**
- **D-1:** Option D — PE decides every predicate itself and imports only `core/types`; pure `src/security/approval-context.ts` recomputes evidence.
- **D-2:** `PolicySnapshot.approvalMaxRisk` (default 2, clamped [0, 3]), passed into PE by `setup.ts`.
- **D-3:** No env var for the ceiling in Stage 2.
- **D-4:** Orchestrator executes only on `allow`; `allow_with_approval` maps to `approval_required` until Stage 4.
- **D-5:** Immutable `AuthorizationRequest` built in Stage 2 (consumed by `invoke` in Stage 4).
- **D-6:** Extra non-overridable checks: TTL ≤ 24 h, 64 lowercase hex hash, integer attempt ≥ 1.
- **D-7:** Freeze `ToolDefinition` copy in `approval-context.ts` (do not freeze at registry seal).
- **D-8:** Keep native-tool classification default unchanged; verified agreement between orchestrator and policy projection.
- **D-9:** Leave base decision for `risk_exceeds_autonomy` unchanged in Stage 2.
- **D-10:** Refine A-4 so `approval-context.ts` is the sole consumer of Stage 1 modules.

### Stage 3 — Scoped Approvals CLI lifecycle & persistence: **Approved for implementation by owner (S3-D1…S3-D6); PR pending owner review.**
- **S3-D1:** Single-log storage (`events.jsonl` + `TaskRecord.approvals?`) under existing `FileTaskStore.acquire(id)` per-task lock, reusing Stage 1 `approvalTransition`.
- **S3-D2:** Narrowly refine `S0-5` & `A-4`: `tasks/types.ts` may import `approvalTransition` + types from `security/approval-types.ts`; `cli.ts`/`cli-task.ts` may import `approval-context.ts` + `parseStrictJson`; `tasks/engine.ts` keeps zero `security/` imports via injected `ApprovalRequestBuilder` port.
- **S3-D3:** Wire 3 lifecycle event hooks in `engine.ts` (`approval_requested` on first eligible reach, `REVOKED` on cancel, `INVALIDATED` on `COMPLETED`/`FAILED`), with zero execution or consumption changes.
- **S3-D4:** Optional `--ttl <seconds>` on `task request-approval` (clamped `[60s, 24h]`) alongside `VANTA_APPROVAL_TTL_MS` (`[60s, 24h]`, default 15m) and `VANTA_APPROVAL_MAX_RISK` (`[0, 3]`, default 2).
- **S3-D5:** Wire Stage 1 `parseStrictJson` into `cli-task.ts` for `task run <file.json>`.
- **S3-D6:** Skip MCP connection in `cli.ts` for `approvals`, `approve`, `reject`, `revoke` (connect only for `run`, `resume`, `request-approval`).

### Stage 4 — ADR-014 A4 conformance & Scoped Approvals atomic consumption/execution: **Approved for implementation by owner (S4-D1…S4-D6); PR pending owner review.**
- **S4-D1:** Land ADR-014 A4 runtime conformance (all 3 `engine.ts` deviations + test updates) as Part A of Stage 4 (ADR-017 B4).
- **S4-D2:** Orchestrator Option 1 (`approval?: ApprovalContext` on `ToolInvocationRequest`/`authorize`, `onDispatch?: (permission) => void`, fail-closed gate requiring `onDispatch` + `approvalId` for `allow_with_approval`, Step 9 validation strictly before Step 10 `markDispatched`).
- **S4-D3:** Pre-dispatch failure (`!dispatched`) on an approval-authorized attempt records `countsAttempt: false` and stops in `AWAITING_APPROVAL` (preserving `GRANTED` for `attempt: 1`) instead of auto-retrying into `attempt: 2`.
- **S4-D4:** Keep full ADR-017 §8 `authorization` audit block (`IDEA-017` / `SA-77`) in Stage 5; Stage 4 writes `approvalId` & `bindingHash` on `step_dispatched`.
- **S4-D5:** Keep `risk_exceeds_autonomy` at autonomy ≥ 1 as `FAILED` in Stage 4 (matching Stage 2 D-9).
- **S4-D6:** Update operational docs (`ARCHITECTURE.md`, `TESTING.md`, `CHANGELOG.md`, `DECISIONS.md`, `PROJECT_STATE.md`); leave merged ADRs (`docs/adr/**`) untouched.

### Stage 5 — Provenance hardening & ADR-017 §8 authorization audit (ADR-017 complete): **Approved for implementation by owner (S5-D1…S5-D5); PR pending owner review.**
- **S5-D1:** Fix transitive simulated (dry-run) taint in `src/tasks/engine.ts` (`isStepTaintedBySimulation` + `usesSimulatedInput` for tool `$fromStep` chains and model steps consuming prior simulated outputs), with zero changes to Stage 1 `approval-types.ts` or frozen vectors.
- **S5-D2:** Add pure, decision-free `src/security/audit.ts` (`"vanta-args-v1\n"` `argHash` + deep-frozen `buildAuthorizationAudit`) wired via `ApprovalRequestBuilder.buildAudit` from `src/cli.ts`; narrowly update `A-4` so `audit.ts` is consumed only by `cli.ts`.
- **S5-D3:** Attach optional `authorization?: AuthorizationAuditRecord` to tool `step_dispatched` and undispatched tool `step_finished` (backward-compatible pre-Stage-5 replay), store optional `lastAuthorization?` on `StepRecord`, and show a compact `\uXXXX`-escaped `auth:` line in `task status` without raw args or duplicated approver identity.
- **S5-D4:** Emit flat `task.authorization` structured log events via `Logger` (never nesting under `"authorization"` in `fields` to avoid `logger.ts` `/authorization/i` redaction, never logging raw `args`), enforced by `S5-3`.
- **S5-D5:** Add behavioral tests for `SA-80` (Phase 1 `runTurn` ignores task approvals) and `SA-81` (forged approval JSON in model output has zero effect) alongside `SA-72…SA-77` and `SA-85`, completing 86/86 ADR-017 coverage.

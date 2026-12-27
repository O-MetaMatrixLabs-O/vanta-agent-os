# Architecture

**Status:** Target architecture for Vanta Agent OS (Phase 0).  
**Note:** The diagram below is **conceptual**. Implementation may diverge; document divergences as ADRs in [DECISIONS.md](./DECISIONS.md).

## Conceptual diagram

```
┌─────────────┐
│  User / UI  │  (CLI, Termux, future web / Tab5 / Cardputer)
└──────┬──────┘
       │
       ▼
┌─────────────┐
│   Gateway   │  (session boundary, authn to local runtime, input validation)
└──────┬──────┘
       │
       ▼
┌─────────────┐
│ Agent Core  │  (plan / step / observe / evaluate; budgets; dry-run)
└──────┬──────┘
       │
       ├──────────────────┐
       ▼                  ▼
┌─────────────┐    ┌──────────────────┐
│ Model Router│    │ Tool Orchestrator│
└──────┬──────┘    └────────┬─────────┘
       │                    │
       ▼                    ├──────────────┬────────────────┐
┌─────────────┐             ▼              ▼                ▼
│  Providers  │      ┌────────────┐ ┌─────────────┐ ┌──────────────┐
│ (Ollama, …) │      │ MCP Client │ │ Native Tools│ │ Future Agents│
└─────────────┘      │  Gateway   │ │  Registry   │ │  (Phase 7+)  │
                     └────────────┘ └─────────────┘ └──────────────┘
```

Cross-cutting: **Permission Engine**, **Task Manager**, **Memory**, **Identity**, **Observability**.

## Subsystems

### Agent Core

Central coordinator. Accepts goals, creates tasks, runs bounded steps, consults the model for planning / tool-call proposals, and never executes tools without Permission Engine approval. `AgentCore`/`StubAgentCore` remain unimplemented placeholders for a future autonomous-execution phase (Phase 3 is retired). Bounded multi-step tasks are implemented by the Phase 2 Task Engine (`src/tasks/`). Phase 1's bounded per-turn behavior lives in `VantaRuntime` (`src/core/runtime.ts`).

### Model Abstraction

`ModelProvider` interface: `generate`, optional `stream`, structured output, tool-call proposals, `capabilities()`, and typed `ModelError`. Phase 1 implements `OllamaProvider` (ADR-007). Streaming is still optional and not yet implemented.

### Model Router

Selects a provider by capability, locality, latency, or cost. Stub in Phase 0; real routing in Phase 6. Keeps Agent Core free of provider-specific logic.

### MCP Gateway

First-class tool boundary via Model Context Protocol. Connect / disconnect servers, list tools, call tools. Maps MCP tools into the Tool Registry with risk metadata. Phase 1 implements `SdkMcpGateway` (official SDK 1.32.1, stdio; ADR-008) and connects one in-repo read-only server (ADR-009). Risk comes from local config, never from server hints.

### Tool Registry (risk LEVEL 0–4)

| Level | Class | Examples (illustrative) |
|-------|--------|-------------------------|
| 0 | Read / no side effects | Read file, list directory, dry queries |
| 1 | Local write (non-destructive) | Create/append file, cache write |
| 2 | Destructive local | Delete, overwrite, chmod |
| 3 | External network / third-party | HTTP to internet, cloud APIs |
| 4 | High-impact | Credentials, payments, system-wide changes |

Registry catalogs tools; it does not execute them.

### Permission Engine

Owns authorization. Inputs: tool name, whether it is registered, locally assigned risk and whether it was classified, configured autonomy level, allow/deny lists, dry-run. Outputs: `allow` | `deny` | `require_approval`, each with a rule id and reason. **The model never self-authorizes.** The engine imports only core primitive types. It has no knowledge of models, providers, MCP, or executors. See ADR-005 and ADR-012.

### Tool Orchestrator

Fixed, intentional pipeline (ADR-012 addendum, 2026-10-07):

1. **Tool identification**: look up the proposed name in the registry. Unknown names continue to step 2 as `registered: false`.
2. **Permission/risk evaluation**: the Permission Engine evaluates registration, deny/allow lists, local risk classification, and autonomy level.
3. **Authorization decision**: `deny` → status `denied`; `require_approval` → status `approval_required` (task-state equivalent `AWAITING_APPROVAL`); only `allow` continues.
4. **Argument/schema validation**: ajv against the tool's JSON Schema; a failure returns status `invalid_arguments` with `validationErrors`.
5. **Tool execution**: with a timeout (or `dry_run_simulated` for allowed tools with risk > 0 in dry-run), then normalization to `success` / `tool_error` / `timeout`.

Authorization is the gate. Syntactically valid arguments never cause execution on their own, and validation runs only for authorized calls. As a result, at autonomy 0 a malformed request returns `approval_required` rather than `invalid_arguments`. The orchestrator fails closed: unknown tools and denied calls never reach validation or execution.

### Task Manager lifecycle

Primary path:

`CREATED` → `PLANNING` → `AWAITING_APPROVAL` → `EXECUTING` → `OBSERVING` → `EVALUATING` → `COMPLETED`

Interrupt / terminal:

`FAILED` | `BLOCKED` | `PAUSED` | `CANCELLED` | `RETRYING`

Transitions are enforced by the Phase 2 Task Engine (ADR-014, `src/tasks/`). Phase 2 uses CREATED, EXECUTING, PAUSED, AWAITING_APPROVAL, BLOCKED, COMPLETED, FAILED, and CANCELLED. PLANNING, OBSERVING, EVALUATING, and RETRYING stay reserved for later phases.

- **BLOCKED** = a step's outcome is unknown on a tool that is not explicitly idempotent. It has no exits in Phase 2 (human resolution is IDEA-009).
- **CANCELLED** = a clean stop with no unresolved outcome.
- **AWAITING_APPROVAL** = the pending step is not permitted by the current policy. `resume` re-evaluates it and does nothing if the step is still not permitted. Changing autonomy is configuration or testing, not approval.
- Tasks are fixed lists of steps from a JSON file. A model step is one call with tools disabled and never alters the step list.

### Autonomous loop (with budgets)

Phase 4. Loop: plan → (approve) → execute tools → observe → evaluate → continue or stop. Hard stops via:

- `maxSteps`, `maxTokens`, `maxDurationMs`, `maxCostUnits`
- Permission denials / missing approvals
- Explicit pause / cancel
- Autonomy ceiling vs tool risk

No unbounded autonomy in CI (see [TESTING.md](./TESTING.md)).

### Memory layers

| Layer | Role |
|-------|------|
| working | Current step context |
| session | Conversation / UI session |
| task | Per-task scratch and outcomes |
| long-term | Durable preferences & facts |
| knowledge | Retrieved / indexed knowledge |

Kinds: **episodic**, **semantic**, **preference**, **procedural**. Persistence backends in Phase 5; Phase 0 types only.

### Identity (separate from runtime)

`IdentityConfig` holds display name, owner, persona summary, instance id — **not** credentials or process secrets. Identity must not be conflated with env config or tool auth.

### Observability fields

Structured logs include: `level`, `message`, `timestamp`, `correlationId`, `taskId`, `toolName`, `modelId`, redacted `fields`. Secret-looking keys are redacted before emit.

### Safety classes

Actions classified as **read** / **write** / **destructive** / **external**, aligned with risk levels. Destructive and external paths require stronger approval defaults.

### Dry-run

Global flag (`VANTA_DRY_RUN`, default `true`). Dry-run **does not bypass** the Permission Engine. When the policy allows a tool with risk > 0, the Orchestrator returns a `dry_run_simulated` result and performs no side effects. Allowed LEVEL 0 read-only tools still execute (ADR-012).

### HITL autonomy LEVEL 0–4

Autonomy level and tool risk level are **separate concepts** (ADR-012, revised 2026-10-07). Being risk LEVEL 0 never authorizes a tool on its own.

| Autonomy | Behavior |
|----------|----------|
| 0 (default) | **Manual confirmation required for every tool call, regardless of risk.** Phase 1 has no approval channel, so the call returns `approval_required` (AWAITING_APPROVAL) and is not executed. |
| N = 1–4 | Classified tools with risk ≤ N are allowed. Risk > N is **denied**. |
| any | Unknown or unclassified tools are **denied**. Denylist/allowlist always apply. |

Configured via `VANTA_AUTONOMY_LEVEL`. To run the risk-0 `get_time` demo, you must elevate explicitly (`VANTA_AUTONOMY_LEVEL=1`).

Configured via `VANTA_AUTONOMY_LEVEL`.

## Design principles for growth

- Prefer small, testable modules with explicit interfaces.
- Promote ideas only through [AGENT_IDEAS.md](./AGENT_IDEAS.md) → owner decision → ADR / roadmap (ADR-006).
- Stabilize the core before branding / productizing as a full Agent OS (Phase 10).
- Optimize for Raspberry Pi 5 resource constraints: lazy loading, bounded memory, no unnecessary cloud deps.

## Phase 0 deliverable boundary

Phase 0 shipped **docs + TypeScript interfaces/stubs + smoke tests**, with no real model calls, MCP connections, or autonomous loop.

## Phase 1 implementation (vertical slice)

```
src/cli.ts  (composition root: the ONLY place concrete classes are chosen)
  ├─ model/providers/ollama.ts ──implements──▶ model/types.ts (ModelProvider)
  ├─ mcp/client.ts (SdkMcpGateway) ──implements──▶ tools/orchestrator.ts (ToolExecutor)
  │     └─ spawns mcp/servers/time-server-stdio.ts (get_time, LEVEL 0) over stdio
  ├─ tools/permissions.ts (PolicyPermissionEngine) ──imports──▶ core/types.ts only
  ├─ tools/orchestrator.ts ──uses──▶ registry, validation (ajv), PermissionEngine, ToolExecutor
  └─ core/runtime.ts (VantaRuntime) ──uses──▶ ModelProvider + ToolRegistry + ToolOrchestrator interfaces
```

Turn flow (ADR-011): user → runtime → model (tools advertised) → ≤3 proposed calls, each going **lookup → permission → validate → execute (timeout) → normalize** → model again **without tools** → answer. Unknown tools (denied by the engine), invalid arguments, denials, approval-required, tool errors, MCP `isError`, and timeouts all come back as structured `ToolInvocationResult`s. The runtime feeds them back to the model; nothing crashes the turn.

Divergences from the conceptual diagram in Phase 1: there is no Gateway layer yet (the CLI talks to the runtime directly), no Model Router (the runtime takes one `ModelProvider`), and no Task Manager in Phase 1 (`AgentCore` remains a stub; bounded tasks arrived in Phase 2 as the Task Engine, `src/tasks/`). These are intentional scope limits, not design changes.

## Phase 2 implementation (Task Engine, ADR-014)

- `src/tasks/types.ts`: definition parsing (strict, frozen), records, transition table, events, pure reducer.
- `src/tasks/store.ts`: `VANTA_DATA_DIR/tasks/<id>/events.jsonl` (append + fsync; the source of truth), `task.json` (atomic snapshot), and `lock` (O_EXCL).
- `src/tasks/clock.ts`: `systemClock` / `FakeClock`.
- `src/tasks/engine.ts`: `TaskEngine` with `create`, `start`, `resume`, `pause`, `cancel`, `get`, `list`. It depends only on narrow interfaces: `TaskToolInvoker` (orchestrator `invoke` + `authorize`), `ToolMetadataLookup` (reads `idempotent`), and `ModelStepRunner` (`VantaRuntime.runTurn` with `toolsEnabled: false`).
- Per tool attempt: `authorize` pre-check (current policy, no execution) → intent event → `orchestrator.invoke` (permission → validate → execute, with the caller's `signal`) → result event. The engine reads permission decisions but never constructs them; the architecture test enforces this.
- `src/cli-task.ts` + `src/cli.ts`: the composition root for `task run | status | resume | pause`.
- **Phase 2.1 (ADR-015):**
  - The lock owner trims an unfinished final event-log line on acquire and records `log_tail_repaired`. Short writes are errors.
  - Model-step logs carry `taskId`/`stepId`/`attempt` (`TurnOptions.logContext`).
  - Dry-run steps are marked `simulated` on the task and step.
- **Direction (ADR-016, not implemented):** Risk, Autonomy, Approval and Provenance are separate concepts. Scoped Approvals are the next capability. A shared composition root (P4) comes before MCP config or a Gateway.
- **Stage 0, shared security setup (P4 / IDEA-019):**
  - `src/security/setup.ts` `createSecuritySetup` is the ONLY construction path for the security state: the deep-frozen `PolicySnapshot` (`src/security/policy-snapshot.ts`: `policyVersion`, autonomy, allowlist, denylist, dry-run), the Permission Engine, the tool registry (sealed after registration), the orchestrator, and a read-only `ToolMetadataLookup`.
  - Both CLI roots (chat turn and `task`) use it. The autonomy shown to the user is read from the same snapshot the Permission Engine was built from.
  - The factory constructs and never decides. The Permission Engine remains the sole authority, keeps a frozen copy of its policy, and its rules are unchanged.
  - Idempotency is metadata only and never an authorization input (ADR-014 A4).
  - `createSecurityCore` (unsealed) exists only for test harnesses that register tools incrementally. Production code may not use it (architecture test).
  - The native-tool classification default (`orchestrator.ts:310`, native tools treated as classified) is unchanged and flagged for review in ADR-017 Stage 2.
- **Stage 1, Scoped Approvals data model + canonicalization (ADR-017; data only, no behavior change):**
  - `src/security/canonicalization.ts`: `vanta-jcs-v1`, a strict subset of RFC 8785. Keys sorted by UTF-16 code units; no Unicode normalization; lone surrogates, NaN/±Infinity, |n| ≥ 2^53, non-JSON types, cycles and sparse arrays rejected; `-0` → `0`; missing key ≠ `null`; limits depth 32 / 1024 members / 64 KiB. Validation precedes serialization, so output is never lossy. `parseStrictJson` rejects duplicate keys and treats `__proto__` as data; it is **not** wired into task loading. Errors are typed (`CanonicalizationError` with `code` and `path`) and fail closed. No `node:crypto`.
  - `src/security/hashing.ts`: `H(tag, v) = SHA-256(UTF-8(tag + "\n") || UTF-8(JCS(v)))` with exactly three tags: `vanta-schema-v1`, `vanta-policy-v1`, `vanta-approval-v1`.
  - `src/security/policy-fingerprint.ts`: minimal projection of the frozen `PolicySnapshot` + sealed-registry `ToolDefinition` (policy version, tool identity, this tool's deny/allow rule, risk/classified/idempotent, autonomy, approval max risk clamped ≤ 3, constant global restrictions). Dry-run is excluded. Never calls `evaluate`.
  - `src/security/approval-types.ts` (the single home for approval types; an independent `src/approvals/`, a second Permission Engine, or a gateway is banned by architecture test S0-4c): `ApprovalEnvelope` (every field required, no wildcards), `bindingHash`, `schemaHash`, provenance labels (`provenanceFor`, `hasSimulatedOrigin`), request nonce, and a **pure** lifecycle transition table (PENDING → GRANTED → CONSUMED; REJECTED / REVOKED / EXPIRED / INVALIDATED terminal). Arguments that cannot be canonically represented make the action **not approvable**; normal authorization is unaffected.
  - Scope (owner decision Q1): "Stage 1 defines the approval event/types semantics necessary for the model, but does not implement durable approval event persistence. Durable event recording belongs to the later stage that introduces approval persistence/consumption."
  - Nothing outside `src/security/` imports these modules (architecture test A-4). They never execute tools, call or bypass the Permission Engine, grant, elevate autonomy, override denials, resume, consume, or dispatch. An approval (record, envelope or hash) grants no authority by itself.
  - Idempotency remains metadata only (ADR-014 A4): "Once a durable dispatch boundary has been crossed and the external outcome cannot be established, the task enters BLOCKED regardless of tool idempotency. Idempotency does not authorize replay or recovery."
  - `canonicalize@5.1.0` is an exact-pinned **devDependency** used only as a differential test reference; production code never imports it (A-1).
- **Stage 2, Scoped Approvals Permission Engine integration (ADR-017; Option D, D-1…D-10):**
  - `src/tools/permissions.ts`: adds `allow_with_approval` (`scoped_approval`), optional `approval` context on `PermissionRequest`, and `approvalMaxRisk` on `PermissionPolicy` (default 2, clamped [0, 3]; risk 4 never approvable). The Permission Engine still imports only `core/types` (S0-4 intact) and never references idempotency (S0-13 intact). Hard denials and autonomy `allow` always take precedence. Extra non-overridable checks enforce TTL ≤ 24 h, 64-hex hashes, and integer attempt ≥ 1 (D-6).
  - `src/security/policy-snapshot.ts` & `src/security/setup.ts`: `PolicySnapshot.approvalMaxRisk` (default 2, clamped [0, 3]) is passed into the PE by `setup.ts` (D-2); no env var in Stage 2 (D-3).
  - `src/security/approval-context.ts`: pure, decision-free context builder (the sole consumer of Stage 1 modules, D-10). Recomputes policy fingerprint, provenance, schema hash, canonical arg clone, envelope, and binding hash from current state into an immutable, deep-frozen `AuthorizationRequest` with a frozen `ToolDefinition` copy (D-5, D-7). Unrepresentable args/schemas yield `recomputedBindingHash: null` (not approvable; normal authorization unaffected).
  - `src/tools/orchestrator.ts`: fail-closed gate (D-4) ensures only `permission.kind === "allow"` reaches validation and execution; `allow_with_approval` maps to `approval_required` until atomic consumption is wired in Stage 4.
  - No production code supplies `request.approval` yet, so no-approval behavior is byte-identical.
- **Stage 3, Scoped Approvals CLI lifecycle & persistence (ADR-017; S3-D1…S3-D6):**
  - Single-log storage (`src/tasks/types.ts`): additive approval lifecycle events (`approval_requested`, `approval_granted`, `approval_rejected`, `approval_revoked`, `approval_expired`, `approval_invalidated`) live in each task's existing `events.jsonl` under `FileTaskStore.acquire(id)` and reduce into `TaskRecord.approvals?` using Stage 1's `approvalTransition` (single lifecycle source of truth).
  - `src/tasks/engine.ts`: keeps zero `security/` imports via an injected `ApprovalRequestBuilder` port from `src/cli.ts`. Wires first-reach `PENDING` creation (SA-37), `CANCELLED` → `REVOKED` (SA-46), `COMPLETED`/`FAILED` → `INVALIDATED` (SA-47), and lock-guarded `requestApproval`, `approve`, `reject`, `revoke`, `listApprovals`. Granting never resumes a task; execution/consumption on `allow_with_approval` remains deferred to Stage 4.
  - `src/cli-task.ts` & `src/cli.ts`: adds `task approvals [id]`, `task request-approval <id> <step> [--ttl <sec>]`, `task approve <id> <step> --hash <prefix>` (≥ 8 hex chars), `task reject`, and `task revoke`. Escapes control chars, non-ASCII, and Unicode bidi overrides as `\uXXXX` in CLI display. Wires `parseStrictJson` into `task run <file.json>` (S3-D5 / SA-11). Skips MCP connection for `approvals`/`approve`/`reject`/`revoke` (S3-D6).
  - `src/config/schema.ts`: `VANTA_APPROVAL_TTL_MS` (default 15m, clamped `[60s, 24h]`) and `VANTA_APPROVAL_MAX_RISK` (default 2, clamped `[0, 3]`), propagated into `PolicySnapshot`.
- **Stage 4, ADR-014 A4 conformance & Scoped Approvals atomic consumption/execution (ADR-017; S4-D1…S4-D6):**
  - **ADR-014 A4 conformance (`src/tasks/engine.ts`):** all three idempotency-based post-dispatch deviations are removed (`recover()`, `classifyTool()` cancel, `classifyTool()` timeout/exception). Crossing `step_dispatched` with an unknown external outcome always enters `BLOCKED` (`outcomeUnknown: true`) regardless of tool idempotency, and no approval can unblock or replay it.
  - **Orchestrator consumption gate (`src/tools/orchestrator.ts`):** `ToolInvocationRequest` and `authorize()` accept optional `approval?: ApprovalContext`; `onDispatch` receives the `PermissionDecision`. `allow_with_approval` executes **only** when `onDispatch` is provided and `approvalId` is present (preserving Phase 1 `runTurn` fail-closed isolation), and Step 9 (`AjvArgumentValidator`) runs strictly before Step 10 (`markDispatched`).
  - **Atomic single-log consumption (`src/tasks/types.ts`, `src/tasks/engine.ts`, `src/cli.ts`):** `step_dispatched` carries optional `approvalId` and `bindingHash`; `reduce()` transitions `GRANTED → CONSUMED` via Stage 1 `approvalTransition` in the same fsynced `events.jsonl` record under the per-task lock. `ApprovalRequestBuilder.prepareExecution` recomputes binding evidence with the candidate's nonce and supplies deep-frozen canonical `authReq.args`. Pre-dispatch failures on approval-authorized attempts preserve `attempts` and `GRANTED` (`S4-D3`).
  - **Stage 5 provenance hardening & §8 authorization audit (`src/security/audit.ts`, `src/tasks/types.ts`, `src/tasks/engine.ts`, `src/cli.ts`, `src/cli-task.ts`):** `isStepTaintedBySimulation` propagates dry-run taint transitively across arbitrary tool `$fromStep` and model-step hops (blocking approval of transitively simulated inputs with zero Stage 1 changes). Pure `src/security/audit.ts` computes domain-separated `argHash` (`vanta-args-v1\n`) and deep-frozen `AuthorizationAuditRecord`, wired via `ApprovalRequestBuilder.buildAudit` from `cli.ts`. Every tool `step_dispatched` and undispatched tool `step_finished` persists optional `authorization` in `events.jsonl` (backward-compatible replay, joining on `approvalId` to `approval_granted`), surfaced as a compact `\uXXXX`-escaped `auth:` line in `task status`, alongside flat `task.authorization` logger telemetry that avoids `logger.ts` `SECRET_KEY_PATTERN` redaction.
  - **Phase 4 Stage 1 bounded loop foundation (`src/tasks/loop-types.ts`, `src/config/schema.ts`, `src/tasks/types.ts`):** Pure, zero-`security/`-import planner schema/parser (`parsePlannerAction` with injected `StrictJsonParser` port), hard-clamped `LoopLimits` (`VANTA_LOOP_MAX_*`), stall fingerprinting, and goal-mode state transitions (`PLANNING`, `EVALUATING` via `GOAL_TRANSITIONS`) with monotonic additive `TaskEvent` reduction (`loop_cycle_started`, `step_planned`, `loop_usage`, `loop_finished`) preserving 100% backward-compatible static Phase 2 replay.
  - **Phase 4 Stage 2 bounded loop engine (`src/tasks/loop-engine.ts`, `src/tasks/engine.ts`):** Goal-mode (`mode: "goal"`) bounded execution loop (`runGoalLoop`) wired into `TaskEngine` (`createGoal`, `start`, `resume`, `pause`, `cancel`, `requestApproval`) with zero `src/security/` imports. Runs 1 combined `PLAN+EVALUATE` structured JSON call per cycle via injected `LoopModelCaller` + `StrictJsonParser`, at most 1 sequential tool call per cycle through `TaskToolInvoker` + `ApprovalRequestBuilder` (synthesizing `$fromStep: plannedBy` for automatic `model_output`/`simulated` provenance), atomic `GRANTED → CONSUMED`, §8 audit, P4-D4 denial feedback, stall detection, hard budgets, and unconditional ADR-014 A4 `BLOCKED`.
  - **Phase 4 Stage 3 CLI `vanta task goal`, `InMemoryTransport` MCP E2E & Phase 4 completion (`src/cli.ts`, `src/cli-task.ts`):** `vanta task goal "<goal>" [--max-cycles <n>] [--max-tokens <n>] [--name <text>]` clamps CLI budget flags via `clampLoopLimit` (P4-D5) and rejects forbidden flags (`--yes`, `--auto-approve`, `--unbounded`). `cli.ts` injects `parseStrictJson` (P4-D7), `loopLimits`, `loopModel` (structured JSON adapter with `tools: undefined`, `temperature: 0`), and `toolCatalog` into `TaskEngine`, while preserving `S3-D6` (read-only/offline commands `status`, `approvals`, `approve`, `reject`, `revoke`, `pause` skip MCP connection). Goal-mode `formatTask` and list output escape `name`, `statusReason`, `goal`, `stopReason`, and `finalAnswer` via `\uXXXX` (`escapeForDisplay`).
  - **MCP Stage M1 config loader (`src/mcp/config.ts`, ADR-019, MCP-D1…MCP-D16):** Pure loader/validator for the optional `VANTA_MCP_CONFIG` file. Unset means the built-in `vanta-time` default; set but missing or invalid fails with `McpConfigError` (never a silent fallback). The file must be a regular file (opened with `O_NOFOLLOW`, so symlinks are refused), owned by the current user, not group/world-writable, and at most 64 KiB. It is parsed with `parseStrictJson` (duplicate keys rejected) against a closed v1 schema: stdio only, `builtin: "vanta-time"` marker, per-server `tools` risk map (integer 0–4, `idempotent` default false), at most 8 servers, and declared tool-name collisions across enabled servers rejected. Secrets are passed only by name through `envPassthrough`; dangerous names (`LD_*`, `DYLD_*`, `PYTHON*`, `NODE_OPTIONS`, `PATH`, `VANTA_*`, …) and any literal `env` map are rejected. Results are deep-frozen. **Not wired into the CLI yet** (Stage M2); `src/mcp/client.ts` is unchanged (Stage M3).
  - **MCP Stage M2 CLI wiring (`src/cli.ts`, `src/mcp/configured-servers.ts`, ADR-019, MCP-D1…MCP-D16):** The composition root loads `VANTA_MCP_CONFIG` through `loadMcpConfig` (unset means the built-in `vanta-time` default; set but missing or invalid fails startup with exit 1, never a fallback) only on paths that connect MCP tools: chat with tools enabled, and `task run|resume|request-approval|goal`. Offline commands (`status`, `approvals`, `approve`, `reject`, `revoke`, `pause`) and chat `--no-tools` never read the config (S3-D6 preserved). `buildMcpServerConfigs` maps enabled configured servers to gateway configs: `builtin: "vanta-time"` uses the existing built-in wiring; stdio servers receive ONLY the `envPassthrough` variables resolved from the parent env (envPassthrough-only, owner decision on PR #16). `ConfiguredMcpGateway` (extends `SdkMcpGateway`) connects and discovers sequentially before `createSecuritySetup` seals the registry: classification comes only from the local `tools` map, unlisted tools and listed tools with non-representable schemas are registered unclassified (denied), a required server failure fails startup, an optional server failure is logged (`mcp.optional_server_skipped`) and the server is skipped entirely, and a bare tool name exposed by two servers fails startup before seal (MCP-D5). Lifecycle hygiene (startup timeouts, discovery caps, stderr capture, output caps, exit-hook reaping) remains Stage M3.
  - **MCP Stage M3 lifecycle & hygiene (`src/mcp/client.ts`, `src/mcp/configured-servers.ts`, ADR-019, MCP-D7…MCP-D10, MCP-D13, MCP-D14):** `startupTimeoutMs` bounds connect + discovery per server; on timeout or failure the pending transport is aborted and its child killed (`abortPending`), then required/optional handling applies as in M2. `callTimeoutMs` caps each call (`min` with the orchestrator timeout); a timed-out call after dispatch keeps existing ADR-014 A4 semantics and is never retried. At most 1 in-flight call per server (MCP-D9): calls are serialized per server, and the orchestrator path waits for the slot BEFORE marking dispatch. Discovery is bounded to `MCP_MAX_LIST_PAGES` (16) pages with cursor-loop detection, and `MCP_MAX_TOOLS_TOTAL` (256) tools across all servers. Tool output text is truncated deterministically at `MCP_MAX_TOOL_OUTPUT_BYTES` (64 KiB, including the `…[truncated]` marker) and oversized structured content is dropped (MCP-D13). Child stderr is piped and only its byte count is tracked; content is never inherited, retained, or logged (MCP-D7). An idempotent, removable `process` exit hook SIGKILLs tracked stdio children, and `close()` SIGKILLs any child still alive after the SDK close (MCP-D14).
  - **MCP Stage M4 approval-invalidation E2E & final docs (ADR-019, MCP-D1…MCP-D16) — MCP Configuration & Gateway complete:** Test- and docs-only stage; no production code changed. `tests/mcp/approval-invalidation-e2e.test.ts` drives the full configured multi-server stdio flow (`loadMcpConfig` → `buildMcpServerConfigs` → `ConfiguredMcpGateway` → `createSecuritySetup` → `TaskEngine` with the CLI's approval-builder logic) across separate boots over one task store. It covers: happy-path grant/resume in static and goal mode (atomic `GRANTED → CONSUMED`, ADR-017 §8 audit); invalidation on resume when the server's tool `inputSchema` changes (`schemaHash`), when the local `tools` map changes `riskLevel` or `idempotent` (`policyHash`), when `approvalMaxRisk` changes (`policyHash` only), or when the server `id` changes; fail-closed denial when a tool is removed from the local `tools` map (unclassified, server `readOnlyHint` ignored); a global deny-list addition winning over a granted approval; hung `tools/list` discovery aborted within `startupTimeoutMs` with the child killed (required fails, optional skipped); and a post-dispatch `callTimeoutMs` timeout on an idempotent tool ending `BLOCKED` with `outcomeUnknown` and never replayed (ADR-014 A4). Summary of the completed feature: `VANTA_MCP_CONFIG` (unset = built-in `vanta-time`; set but invalid = startup failure), stdio only, at most 8 servers, child env **envPassthrough-only** (no literal `env` map), classification only from the local `tools` map, and the M3 lifecycle limits. Residual risks R-1…R-3 from ADR-019 remain accepted: the binding does not include the server command/args/env, a server can change behavior without changing its schema, and SIGKILL of Vanta itself can orphan children.

- `src/tasks/lock.ts`: the lock owner record, staleness assessment (injectable `LockEnvironment`), race-checked reclaim, and owner-only release.
- **'Sent' checkpoint invariant:** the checkpoint must be durably persisted before the external request is initiated. If it cannot be durably persisted, the external request MUST NOT be sent (ADR-014 A1).
- **Dispatch point:** `ToolInvocationRequest.onDispatch`, `ToolExecutor.reportsDispatch` and `ToolInvocationResult.dispatched`. The engine writes `step_dispatched` before the request is sent, so recovery can tell intent-only from dispatched.
- **Cross-process pause:** `tasks/<id>/control/pause-request`, which is written by anyone and consumed only by the lock owner at step boundaries (ADR-014 addendum A2).

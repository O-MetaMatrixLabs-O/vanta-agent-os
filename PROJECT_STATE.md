# Project State

**Last updated:** 2026-10-07 (America/Chicago)

## Current phase

- **Phase 1 (Minimum Viable Agent): merged into `main`** by the owner (PR #1, 2026-10-07).
- **Phase 2 (Task Engine): ADR-014 Accepted 2026-10-07** with owner decisions D1–D10. **Merged into `main`** by the owner (PR #3, 2026-10-07; merge commit `f0530db`). PR #2 is superseded. 118 tests pass, 2 skipped (live). Review changes (pause, stale-lock recovery, dispatch-aware outcomeUnknown) are documented in the ADR-014 addendum.
- **Owner-approved 2026-10-07:**
  - MCP isError replies stay known failures (IDEA-014 PROPOSED).
  - Failures before the 'sent' checkpoint may retry.
  - Old, empty or malformed lock formats are refused, not migrated.
  - AWAITING_APPROVAL cannot be paused.
  - There is no CREATED pause in Phase 2. Phase 3 is retired; nothing beyond Phase 2 has started.
- **Post-Phase-2 architecture review: complete, awaiting owner** ([docs/reviews/2026-10-07-post-phase-2-review.md](./docs/reviews/2026-10-07-post-phase-2-review.md)).
  - Grade B+.
  - One corrective defect, C1: a torn event-log tail followed by an append makes the log unreadable. It fails closed.
  - Plus C2, docs drift.
  - New PROPOSED ideas IDEA-016–021.
- **Phase 2.1 (Task Engine Hardening, ADR-015): implemented, PR awaiting owner review.** It covers C1, C2, P5 and P6; 127 passed, 2 skipped.
- **Owner direction 2026-10-07 (ADR-016, accepted in principle, NOT implemented):**
  - The next capability is **Scoped Approvals**; it has **not started**.
  - P1 and P2 are approved in principle; P3 is deferred; P4 is required before MCP config or a Gateway.
- **Stage 0, shared security setup (P4 / IDEA-019): implemented on branch `stage-0/shared-security-setup`, PR awaiting owner review.** Single construction path (`src/security/setup.ts`), frozen policy snapshot, sealed registry, no rule changes. It is the prerequisite for ADR-017 Stages 1–5. Approvals are not implemented.
- **Stage 0: merged into `main`** (PR #7, merge commit `37b9cc4`).
- **Stage 1, Scoped Approvals data model + canonicalization (ADR-017): implemented on branch `stage-1/data-model-canonicalization`, PR awaiting owner review.** Data model only: `vanta-jcs-v1` canonicalization, domain-separated hashing, policy fingerprint, approval envelope / binding hash / provenance / pure lifecycle table in `src/security/`. No consumer outside `src/security/`; **no authorization behavior change; approvals still cannot be requested, granted or consumed.** "Stage 1 defines the approval event/types semantics necessary for the model, but does not implement durable approval event persistence. Durable event recording belongs to the later stage that introduces approval persistence/consumption."
- **Stage 1: merged into `main`** (PR #8, merge commit `6c4c032`).
- **Stage 2, Scoped Approvals Permission Engine integration (ADR-017, D-1…D-10): implemented on branch `feat/stage-2-permission-engine-integration`, PR awaiting owner review.** PE supports `allow_with_approval` with hard-denial precedence, risk ceiling from frozen policy, and candidate validation; `src/security/approval-context.ts` builds immutable `AuthorizationRequest` evidence; orchestrator fails closed on non-`allow` kinds until Stage 4 consumption. No production consumer wires approvals yet; **no-approval behavior is byte-identical.**
- **Stage 2: merged into `main`** (PR #9, merge commit `343ef53`).
- **Stage 3, Scoped Approvals CLI lifecycle & persistence (ADR-017, S3-D1…S3-D6): implemented on branch `feat/stage-3-cli-lifecycle`, PR awaiting owner review.** Single-log approval events in `events.jsonl` under per-task lock, 5 CLI commands (`approvals`, `request-approval`, `approve`, `reject`, `revoke`) with `\uXXXX` bidi/control escaping, `VANTA_APPROVAL_TTL_MS` & `VANTA_APPROVAL_MAX_RISK` config clamping, and `parseStrictJson` on `task run`. Granting never resumes a task; atomic consumption and execution on `allow_with_approval` remain Stage 4.
- **Stage 3: merged into `main`** (PR #10, merge commit `e4dfa18`).
- **Stage 4, ADR-014 A4 conformance & Scoped Approvals atomic consumption/execution (ADR-017, S4-D1…S4-D6): implemented on branch `feat/stage-4-atomic-consumption-execution`, PR awaiting owner review.** All three A4 post-dispatch idempotency deviations removed; atomic `GRANTED → CONSUMED` in `step_dispatched` under per-task lock; orchestrator `allow_with_approval` gated on `onDispatch` + `approvalId` with Step 9 schema validation strictly before Step 10 consumption. Stage 5 (full §8 provenance/audit polish) remains next.
- **Stage 4: merged into `main`** (PR #11, merge commit `4a656af`).
- **Stage 5, Provenance hardening & ADR-017 §8 authorization audit (ADR-017 complete — 86/86, S5-D1…S5-D5): implemented on branch `feat/stage-5-provenance-audit`, PR awaiting owner review.** Transitive dry-run taint across arbitrary tool/model hops in `engine.ts`, pure `src/security/audit.ts` (`vanta-args-v1` `argHash` + deep-frozen `AuthorizationAuditRecord`), optional `authorization` on tool `step_dispatched` & undispatched `step_finished` (backward-compatible replay), compact escaped `auth:` line in `task status`, flat `task.authorization` telemetry without logger redaction, and behavioral `SA-80`/`SA-81` tests completing 86/86 ADR-017 coverage.
- **Stage 5: merged into `main`** (PR #12, merge commit `d52e83f`, ADR-017 complete — 86/86).
- **Phase 4 Stage 1, Bounded Autonomous Execution foundation (ADR-018, P4-D1…P4-D8): implemented on branch `feat/phase-4-stage-1-loop-foundation`, PR awaiting owner review.** Pure `src/tasks/loop-types.ts` (strict closed-key planner parser via injected `StrictJsonParser` port, budgets, stop reasons, stall fingerprinting), clamped `LoopLimits` in `src/config/schema.ts`, and goal-mode transitions (`PLANNING`, `EVALUATING`) + monotonic additive `TaskEvent`/`reduce()` in `src/tasks/types.ts`. Runtime loop execution (P4-Stage 2) and CLI `task goal` (P4-Stage 3) follow.
- **Phase 4 Stage 1: merged into `main`** (PR #13, merge commit `c693eb2`).
- **Phase 4 Stage 2, Bounded Autonomous Execution Loop Engine (ADR-018, P4-D1…P4-D8): implemented on branch `feat/phase-4-stage-2-loop-engine`, PR awaiting owner review.** Single-log `src/tasks/loop-engine.ts` + `TaskEngine` goal-mode wiring (`PLANNING → EVALUATING → EXECUTING`), synthesized `model_output:<planId>` + `simulated:<planId>` provenance, HITL `AWAITING_APPROVAL` approve+resume without re-planning, atomic `GRANTED → CONSUMED`, ADR-014 A4 `BLOCKED`, P4-D4 denial feedback, stall detection, and all hard budgets. CLI `vanta task goal` & E2E (P4-Stage 3) follow.
- **Phase 4 Stage 2: merged into `main`** (PR #14, merge commit `a4fc4ba`).
- **Phase 4 Stage 3, `vanta task goal` CLI & `InMemoryTransport` MCP E2E (ADR-018 — Phase 4 complete, P4-D1…P4-D8): implemented on branch `feat/phase-4-stage-3-cli-e2e`, PR awaiting owner review.** Adds `vanta task goal` with clamped budget flags, injects `parseStrictJson`/`loopModel`/`toolCatalog`/`loopLimits` from `src/cli.ts` while preserving `S3-D6` offline commands, escapes goal-mode CLI output via `\uXXXX`, and verifies full `InMemoryTransport` MCP + PE + HITL + A4 E2E flows (345 passed, 2 skipped).
- **MCP Stage M1, config loader (ADR-019, MCP-D1…MCP-D16): implemented on branch `feat/mcp-stage-m1-config-loader`, PR awaiting owner review.** Pure `src/mcp/config.ts` (`VANTA_MCP_CONFIG` loader with strict `parseStrictJson` v1 schema, file hygiene, env passthrough rules, deep-frozen output), not yet wired into the CLI (Stage M2). 370 passed, 2 skipped.
- **MCP Stage M2, CLI wiring (ADR-019, MCP-D1…MCP-D16): implemented on branch `feat/mcp-stage-m2-cli-wiring`, PR awaiting owner review.** `src/cli.ts` loads `VANTA_MCP_CONFIG` only on connecting paths (S3-D6 preserved); `src/mcp/configured-servers.ts` maps configured servers with envPassthrough-only child env, local-map-only classification, required/optional failure handling, and pre-seal runtime collision detection. envPassthrough-only (no literal `env`) confirmed by the owner on PR #16. Stage M3 lifecycle hygiene follows.
- **MCP Stage M3, lifecycle & hygiene (ADR-019, MCP-D1…MCP-D16): implemented on branch `feat/mcp-stage-m3-lifecycle-hygiene`, PR awaiting owner review.** Startup timeouts with child cleanup, per-server call timeout cap, 1 in-flight call per server, 16-page and 256-tool discovery caps with cursor-loop detection, deterministic 64 KiB output truncation, piped child stderr (byte count only), and exit-hook/close child cleanup. Stage M4 approval-invalidation E2E follows.
- **MCP Stage M4, approval-invalidation E2E & final docs (ADR-019, MCP-D1…MCP-D16): implemented on branch `feat/mcp-stage-m4-e2e-docs`, PR awaiting owner review.** Test- and docs-only. 13 E2E tests over configured stdio servers verify approval invalidation on schema, risk-map, ceiling and server-id changes, fail-closed handling of unlisted tools and deny-list changes, hung-discovery startup timeout, and A4 timeout blocking. **MCP Configuration & Gateway (M1–M4) is complete once this PR is merged.**

- **Next phase (previous note): TBD by the owner.** The number 3 is retired. The review recommends a small corrective Phase 2.1, then per-step approvals (IDEA-008), before Phase 4.
- **Roadmap renumbered (D1):** old 1 + old 2 (Tool System) → Phase 1 (complete); old 3 (Task Engine) → Phase 2; the number 3 is retired; 4–10 are unchanged.

Phase 0 is complete. ADR-003 is accepted. ADR-012 was revised and approved on 2026-10-07 and includes a pipeline-ordering addendum.

## What works

- **A) Plain response:** user → `VantaRuntime` → `ModelProvider` (`OllamaProvider`, `/api/chat`) → answer.
- **B) One tool round:** user → runtime → model proposes `get_time` → orchestrator (Permission Engine → schema validation → MCP execution with timeout) → result → model (no tools) → answer.
  - At the default autonomy 0, the call returns `approval_required` (AWAITING_APPROVAL) and is **not executed**. The CLI prints an APPROVAL REQUIRED notice.
  - With explicit `VANTA_AUTONOMY_LEVEL=1`, `get_time` (risk 0) executes.
- In-repo read-only MCP server `vanta-time`, exposing `get_time` (LEVEL 0), spawned over stdio.
- Deterministic permission policy (ADR-012 rev.): unknown → deny; denylist/allowlist; unclassified → deny; autonomy 0 → approval required; risk ≤ N → allow; risk > N → deny.
- Structured JSON logs on stderr with redaction. Fields: timestamp, sessionId, turnId, model, tool, redacted args, permission decision/reason, status, latency, error.
- Thin CLI: `npm run vanta -- "prompt"`.

## How to run

```bash
npm install                  # use npx npm@10 install if Debian npm 9.2 errors (ADR-013)
npm test                     # hermetic; no Ollama needed
npm run typecheck
ollama pull llama3.2         # or qwen2.5:3b, see README
npm run vanta -- --no-tools "Say hello in one sentence."
npm run vanta -- "What time is it in Tokyo? Use the get_time tool."                          # autonomy 0 → APPROVAL REQUIRED, not executed
VANTA_AUTONOMY_LEVEL=1 npm run vanta -- "What time is it in Tokyo? Use the get_time tool."   # explicit elevation → runs
```

## Test results (2026-10-07)

- `npm test`: 9 files (8 passed, 1 skipped); **51 tests passed**. The 2 skipped tests are opt-in live Ollama tests (`VANTA_LIVE_OLLAMA=1`).
- `npm run typecheck`: clean (src + tests).
- `npm audit`: 0 vulnerabilities.
- The CLI was smoke-tested end to end against a local mock Ollama HTTP server: plain answer, tool success, denylist denial, and unreachable endpoint (exit 2) on 2026-10-06. On 2026-10-07 it was re-checked at autonomy 0 (approval required, not executed) and autonomy 1 (get_time runs).
- A mutation check confirmed the policy tests fail when autonomy 0 is weakened to auto-allow risk-0 tools.
- Not yet run against real Ollama on Raspberry Pi 5.

## Known limitations

- Only one tool round per turn (≤3 calls, ≤2 model calls). There is no multi-step reasoning by design.
- There is no interactive approval yet (IDEA-005). At the default autonomy 0, **no tool ever runs**; running `get_time` requires explicit `VANTA_AUTONOMY_LEVEL=1`.
- There is no streaming, no conversation history across CLI invocations, and no persistence or memory.
- Tool-call quality depends on the local model. Small models may skip tools or hallucinate arguments; validation catches the malformed cases.
- Tool output is passed to the model as data. Prompt injection via tool output is mitigated only by the system prompt (IDEA-007).
- The MCP SDK is pinned to the v1 line (1.32.1); a v2 migration is proposed (IDEA-004).
- Debian's npm 9.2 cannot add these dependencies (arborist bug); use npm ≥10.

## Blockers

- Phase 2 has no approval mechanism (D2): at autonomy 0 every tool step stops in AWAITING_APPROVAL. BLOCKED tasks have no exits (D5; IDEA-009). Task retention is unmanaged (D7; IDEA-012).

## Next actions

1. Owner reviews ADR-014 and answers its open questions (numbering, approval path, model steps, defaults, cancel semantics, idempotency, storage, interface additions).
2. Owner runs Phase 1 against real Ollama on the Pi 5, if not done yet.
3. Owner reviews and merges the Phase 2 PR. Phase 3 is retired; nothing beyond Phase 2 starts without approval.

## Notes

- Ideas in `AGENT_IDEAS.md` (now IDEA-001 to IDEA-012) are **not** active requirements.
- Do not promote scope silently across phases (ADR-006).

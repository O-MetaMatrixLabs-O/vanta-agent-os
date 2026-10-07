# Agent Ideas (proposal inbox)

This file is the **proposal system** for Vanta Agent OS.

- Entries are **not** requirements and **not** approved work.
- Do not implement an idea until the owner sets a decision and a phase.
- See ADR-006 (phase discipline).

## Required fields

Each idea must include:

| Field | Description |
|-------|-------------|
| ID | Stable id, e.g. `IDEA-001` |
| Date | ISO date |
| Title | Short name |
| Category | e.g. client, safety, multi-agent, UX |
| Problem | What pain exists |
| Proposed capability | What we might build |
| Why useful | Value hypothesis |
| Architecture impact | Subsystems touched |
| Security implications | Risk / permission notes |
| Resource implications | CPU / RAM / storage (esp. Pi) |
| Dependencies | Other phases / ideas / ADRs |
| Potential risks | Failure modes |
| Estimated complexity | S / M / L / XL |
| Suggested implementation phase | Number or "later" |
| Status | `PROPOSED` until decided |
| Owner decision | Empty until Matthew decides |

---

## IDEA-001

- **ID:** IDEA-001
- **Date:** 2026-10-06
- **Title:** Tab5 handheld client
- **Category:** client / device
- **Problem:** Primary host is Pi-centric; a pocket client would enable field use without a full desktop UI.
- **Proposed capability:** Thin Tab5 client that talks to the Gateway over LAN; displays task status and approval prompts.
- **Why useful:** Aligns with device ecosystem vision; validates Gateway contract early.
- **Architecture impact:** Gateway API surface, Identity display, Observability for remote sessions.
- **Security implications:** Pairing / local auth; prevent open LAN agent control; autonomy still enforced server-side.
- **Resource implications:** Client is thin; host Pi still runs model + tools.
- **Dependencies:** Phase 1 Gateway basics; Phase 9 device ecosystem.
- **Potential risks:** Premature hardware lock-in; UX distraction from core runtime.
- **Estimated complexity:** L
- **Suggested implementation phase:** 9
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-002

- **ID:** IDEA-002
- **Date:** 2026-10-06
- **Title:** Dry-run visualization UI
- **Category:** safety / UX
- **Problem:** Dry-run results are hard to inspect without a dedicated view of “what would have happened.”
- **Proposed capability:** UI panel listing simulated tool calls, predicted side effects, and permission decisions under dry-run.
- **Why useful:** Builds trust before raising autonomy; aids debugging of Permission Engine.
- **Architecture impact:** Observability export, Tool Orchestrator dry-run payloads, Gateway/UI.
- **Security implications:** Must not leak secrets in simulated args; redaction required.
- **Resource implications:** Modest; store recent dry-run traces in session memory.
- **Dependencies:** Phase 1 tool system foundation (formerly "Phase 2"); partial Phase 5 session memory.
- **Potential risks:** Users confuse simulation with execution; UI scope creep.
- **Estimated complexity:** M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "2" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-003

- **ID:** IDEA-003
- **Date:** 2026-10-06
- **Title:** Multi-agent supervisor
- **Category:** multi-agent
- **Problem:** Complex goals may benefit from specialist agents, but coordination can become a monolith.
- **Proposed capability:** Optional supervisor that delegates sub-tasks to specialist agent instances with separate identities.
- **Why useful:** Potential parallelism and specialization — **value must be measured** before committing (Phase 8).
- **Architecture impact:** Agent Core multiplicity, Task Manager hierarchy, Identity, Permission Engine (no bypass).
- **Security implications:** Supervisor must not escalate privileges beyond per-agent autonomy; shared tool misuse risk.
- **Resource implications:** Multiple model contexts on Pi may be prohibitive; needs budget partitioning.
- **Dependencies:** Phases 3–7 stable; Phase 8 evaluation gate.
- **Potential risks:** Complexity explosion; opaque failure modes; resource exhaustion.
- **Estimated complexity:** XL
- **Suggested implementation phase:** 8 (only if measured value justifies)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-004

- **ID:** IDEA-004
- **Date:** 2026-10-06
- **Title:** Migrate MCP integration to SDK v2 split packages
- **Category:** dependencies / MCP
- **Problem:** Phase 1 pins `@modelcontextprotocol/sdk` 1.32.1 (v1 line). Upstream now publishes the stable v2 line as `@modelcontextprotocol/client` / `server`, implementing a newer MCP spec revision.
- **Proposed capability:** Move `src/mcp/` to the v2 client/server packages, using the upstream codemod where it applies, and re-run the MCP test suite.
- **Why useful:** Tracks the current spec and the maintained release line, with a smaller client-only dependency footprint.
- **Architecture impact:** Contained to `src/mcp/` and the test helpers; the gateway interface stays the same.
- **Security implications:** Review changes to transport and auth defaults. Keep spawned-server environments minimal.
- **Resource implications:** Neutral to slightly smaller install.
- **Dependencies:** Phase 1 merged; v2 requires Node ≥20 (already the baseline).
- **Potential risks:** API churn, and behavior differences for older servers.
- **Estimated complexity:** S–M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "2" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-005

- **ID:** IDEA-005
- **Date:** 2026-10-06
- **Title:** Interactive human approval channel for `require_approval`
- **Category:** safety / UX
- **Problem:** In Phase 1, nothing can grant approval. At the default autonomy 0 (manual confirmation for every call, ADR-012 rev. 2026-10-07), no tool ever executes; users must raise `VANTA_AUTONOMY_LEVEL` globally instead.
- **Proposed capability:** A CLI prompt (later a Gateway/UI event) that shows the tool, redacted arguments, risk, and reason, and asks for allow-once or deny. The decision is recorded in logs.
- **Why useful:** Enables safe use of LEVEL 1+ tools without raising global autonomy.
- **Architecture impact:** Permission Engine decision flow, Orchestrator, CLI/Gateway, Observability.
- **Security implications:** Approvals must be bound to the exact call (tool + args hash). No blanket approvals; approvals time out.
- **Resource implications:** Negligible.
- **Dependencies:** Phase 1 tool system foundation (formerly "Phase 2"); IDEA-002 (dry-run UI) is complementary.
- **Potential risks:** Approval fatigue, and users approving without reading.
- **Estimated complexity:** M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "2" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-006

- **ID:** IDEA-006
- **Date:** 2026-10-06
- **Title:** Declarative MCP server config file (`VANTA_MCP_CONFIG`)
- **Category:** MCP / configuration
- **Problem:** Phase 1 hard-wires the in-repo time server in the CLI.
- **Proposed capability:** A JSON config listing MCP servers (command, args, env allowlist) with a per-tool local risk classification, validated at startup.
- **Why useful:** Adds tools without code changes, and keeps risk classification explicit and reviewable.
- **Architecture impact:** Config schema, CLI composition root, MCP gateway.
- **Security implications:** The config can spawn arbitrary processes, so treat it as trusted local input. Never put secrets inline; reference env names instead. Unclassified tools stay LEVEL 4.
- **Resource implications:** Each stdio server is a process; this matters on a Pi.
- **Dependencies:** Phase 1 tool system foundation (formerly "Phase 2").
- **Potential risks:** Misclassified risk levels; tool name collisions across servers (the registry currently rejects duplicates).
- **Estimated complexity:** M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "2" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-007

- **ID:** IDEA-007
- **Date:** 2026-10-06
- **Title:** Tool-output hardening (size limits + injection guards)
- **Category:** safety
- **Problem:** Tool output is fed back to the model verbatim. A large or adversarial output could exhaust a small model's context or carry prompt-injection text.
- **Proposed capability:** Per-tool output byte limits with truncation markers, clear data delimiters in the tool messages, and optional heuristics that flag instruction-like content.
- **Why useful:** Matters once third-party or network tools exist; protects the small context windows of Pi-class models.
- **Architecture impact:** Orchestrator normalization, runtime message assembly, Observability.
- **Security implications:** Defense-in-depth only. The Permission Engine remains the real boundary.
- **Resource implications:** Reduces token usage on constrained hardware.
- **Dependencies:** Phase 1 tool system foundation (formerly "Phase 2").
- **Potential risks:** Truncation hiding needed data; false positives.
- **Estimated complexity:** S–M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "2" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-008

- **ID:** IDEA-008
- **Date:** 2026-10-07
- **Title:** Task-level approval resume (bound approvals)
- **Category:** safety / tasks
- **Problem:** Under ADR-014 (D2), Phase 2 has **no** approval mechanism. At autonomy 0, a tool step leaves the task in AWAITING_APPROVAL, and `task resume` only re-checks the current policy. Raising global autonomy is a deliberate configuration or testing change, **not** an approval, and must not be used or described as one. So there is no sanctioned way to approve one specific step.
- **Proposed capability:** An owner command approves exactly one pending step: approval is bound to taskId, stepId, toolName, and an args hash, and is single-use with an expiry. On resume, the Permission Engine honors the approval token for that call only.
- **Why useful:** Lets a specific read-only or write step run without globally elevating autonomy.
- **Architecture impact:** Permission Engine input gains an optional approval token. Task store records approvals. CLI/Gateway command added.
- **Security implications:** The approval must be unforgeable by the model, stored only through the owner path, and fully audited. It never applies to unknown or unclassified tools.
- **Resource implications:** Negligible.
- **Dependencies:** ADR-014 implemented; relates to IDEA-005 (interactive approval).
- **Potential risks:** Approval fatigue; approval scope creep (blanket approvals).
- **Estimated complexity:** M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "3" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-009

- **ID:** IDEA-009
- **Date:** 2026-10-07
- **Title:** Owner resolution of OUTCOME_UNKNOWN steps
- **Category:** tasks / recovery
- **Problem:** Under ADR-014 (D5), a task becomes BLOCKED with `outcomeUnknown: true` when a step on a non-explicitly-idempotent tool is interrupted (cancel, timeout, crash, failure) and its outcome cannot be established. In Phase 2, BLOCKED has **no exits**: it cannot be resumed, cancelled, or failed. Human resolution is required but has no mechanism.
- **Proposed capability:** An owner command chooses `assume_done` (with a manually supplied result), `rerun` (an explicit new attempt), or `fail`. It allows BLOCKED → EXECUTING only through that command.
- **Why useful:** Recovers long tasks after crashes without redoing completed work.
- **Architecture impact:** Task state machine (one new allowed transition, owner-only), events, CLI.
- **Security implications:** `rerun` may duplicate side effects; it requires an explicit owner choice and is audited. Permission is re-evaluated.
- **Resource implications:** Negligible.
- **Dependencies:** ADR-014 implemented.
- **Potential risks:** Wrong manual choice causing duplicate actions.
- **Estimated complexity:** S–M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "3" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-010

- **ID:** IDEA-010
- **Date:** 2026-10-07
- **Title:** Cross-process task control and stale-lock detection
- **Category:** tasks / operations
- **Problem:** The single-writer lock prevents `vanta task cancel/status` from another shell while a task runs. A hard crash leaves a stale lock.
- **Proposed capability:** Read-only status from snapshots without taking the lock; cancel via a `cancel.request` marker file polled at step boundaries and during backoff; stale-lock detection by pid liveness and start time.
- **Why useful:** Practical operation on a headless Pi over SSH.
- **Architecture impact:** Task store and engine polling; CLI.
- **Security implications:** Marker files must live inside VANTA_DATA_DIR with owner-only permissions. Stale-lock logic must not break locks held by live processes.
- **Resource implications:** Minor polling I/O, only at step boundaries.
- **Dependencies:** ADR-014 implemented.
- **Potential risks:** Race conditions between marker and engine.
- **Estimated complexity:** S–M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "3" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-011

- **ID:** IDEA-011
- **Date:** 2026-10-07
- **Title:** Step output templating between tool steps
- **Category:** tasks
- **Problem:** ADR-014 tool steps take literal arguments only. Data flows only into model steps (an auto-appended summary).
- **Proposed capability:** Restricted references such as `{{steps.<id>.output.<jsonPath>}}` in tool args, resolved after the referenced step succeeded. The resolved args are then schema-validated as usual (after authorization).
- **Why useful:** Real multi-step chains, such as look up something and then use the result.
- **Architecture impact:** Task types, engine argument resolution.
- **Security implications:** Tool output becomes tool input, which is a prompt- and argument-injection vector. It needs strict typing, size limits, and the IDEA-007 hardening.
- **Resource implications:** Negligible.
- **Dependencies:** ADR-014 implemented; IDEA-007.
- **Potential risks:** Injection; confusing failures when referenced output shapes change.
- **Estimated complexity:** M
- **Suggested implementation phase:** unassigned (post-Phase 2; was "3" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-012

- **ID:** IDEA-012
- **Date:** 2026-10-07
- **Title:** Task event-log compaction and retention
- **Category:** tasks / storage
- **Problem:** events.jsonl grows forever. On SD cards, unbounded growth and many small files are undesirable.
- **Proposed capability:** On reaching a terminal state, optionally compact to a final snapshot plus a summarized audit, and delete or archive tasks older than N days (configurable, default keep).
- **Why useful:** Bounded disk use on Pi and Termux.
- **Architecture impact:** Task store.
- **Security implications:** Retention must not delete audit records the owner wants. Deletion is an explicit config choice.
- **Resource implications:** Reduces storage. Compaction writes are occasional.
- **Dependencies:** ADR-014 implemented.
- **Potential risks:** Losing audit history; bugs in compaction.
- **Estimated complexity:** S
- **Suggested implementation phase:** unassigned (post-Phase 2; was "3" before the 2026-10-07 renumbering)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-013

- **ID:** IDEA-013
- **Date:** 2026-10-07
- **Title:** Mid-operation interruption (pause inside a long step)
- **Category:** tasks
- **Problem:** Phase 2 pause only takes effect at step boundaries. A long tool call cannot be paused, only cancelled, and cancelling a dispatched non-idempotent call makes the task BLOCKED.
- **Proposed capability:** Tools that declare a resumable or checkpointable protocol (e.g. MCP progress plus a resume token) could be suspended mid-call without an unknown outcome.
- **Why useful:** Long-running jobs on constrained hardware.
- **Architecture impact:** A tool capability declaration, orchestrator support, and new step events.
- **Security implications:** Must never turn an interruption into an unknown outcome silently. Fall back to boundary-only pause.
- **Resource implications:** Low.
- **Dependencies:** ADR-014; MCP protocol support.
- **Potential risks:** Few tools support it; the semantics are easy to get wrong.
- **Estimated complexity:** M–L
- **Suggested implementation phase:** unassigned (post-Phase 2)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-014

- **ID:** IDEA-014
- **Date:** 2026-10-07
- **Title:** Per-tool "error may imply partial effect" declaration
- **Category:** tools / tasks
- **Problem:** An MCP `isError` response is treated as a known failure. Some tools could fail after a partial side effect.
- **Proposed capability:** A local config flag that classifies `isError` from a given tool as `outcomeUnknown` (→ BLOCKED).
- **Why useful:** More precise handling for tools with partial effects.
- **Architecture impact:** Tool metadata and the engine's classification.
- **Security implications:** Conservative direction only; it can only make outcomes *more* cautious.
- **Resource implications:** None.
- **Dependencies:** ADR-014 addendum A1.
- **Potential risks:** Over-blocking.
- **Estimated complexity:** S
- **Suggested implementation phase:** unassigned (post-Phase 2)
- **Status:** PROPOSED
- **Owner decision:**

---

## IDEA-015

- **ID:** IDEA-015
- **Date:** 2026-10-07
- **Title:** Lease-based task locks for multi-host or shared storage
- **Category:** tasks / devices
- **Problem:** Lock staleness can only be proven on the same host. Locks from other hosts are always refused and need manual recovery.
- **Proposed capability:** Heartbeat-renewed leases with fencing tokens on every event append.
- **Why useful:** A future multi-device setup (Phase 9).
- **Architecture impact:** Store and engine (fencing).
- **Security implications:** Clock skew and split-brain must not cause double execution. Fencing is mandatory.
- **Resource implications:** Periodic writes.
- **Dependencies:** ADR-014 addendum A3.
- **Potential risks:** Complexity; false takeovers.
- **Estimated complexity:** M
- **Suggested implementation phase:** unassigned (Phase 9 candidate)
- **Status:** PROPOSED
- **Owner decision:**

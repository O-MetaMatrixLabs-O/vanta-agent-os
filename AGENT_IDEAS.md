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
- **Dependencies:** Phase 2 tool system; partial Phase 5 session memory.
- **Potential risks:** Users confuse simulation with execution; UI scope creep.
- **Estimated complexity:** M
- **Suggested implementation phase:** 2–4 (after tools exist)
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
- **Suggested implementation phase:** 2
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
- **Dependencies:** Phase 2 tool system; IDEA-002 (dry-run UI) is complementary.
- **Potential risks:** Approval fatigue, and users approving without reading.
- **Estimated complexity:** M
- **Suggested implementation phase:** 2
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
- **Dependencies:** Phase 2.
- **Potential risks:** Misclassified risk levels; tool name collisions across servers (the registry currently rejects duplicates).
- **Estimated complexity:** M
- **Suggested implementation phase:** 2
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
- **Dependencies:** Phase 2.
- **Potential risks:** Truncation hiding needed data; false positives.
- **Estimated complexity:** S–M
- **Suggested implementation phase:** 2
- **Status:** PROPOSED
- **Owner decision:**

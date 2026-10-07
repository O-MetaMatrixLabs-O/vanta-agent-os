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

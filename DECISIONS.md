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
- **Status:** Proposed — awaiting owner confirmation
- **Decision (recommendation):** **TypeScript on Node.js 20+** (scaffold uses `engines.node >= 20`, npm, Vitest). Package name `@metamatrix/vanta-agent-os`.
- **Rationale:**
  - Primary target is Raspberry Pi 5 + Ollama + **MCP-native** tooling.
  - Official MCP **TypeScript SDK v2** is mature and actively maintained (`@modelcontextprotocol/client` / `@modelcontextprotocol/server`, Node 20+, ESM-first, large install base).
  - Strong typing helps keep Permission Engine, Tool Registry, and Task lifecycle boundaries explicit as the system grows — reducing monolith risk.
  - Node runs adequately on Pi 5 class hardware for a local agent host; Ollama remains a separate process over HTTP.
  - Python 3.12+ remains a viable alternative (excellent ML/ops ecosystem) but MCP client maturity and typed boundary enforcement currently favor TypeScript for this MCP-first core.
- **Scaffold note:** Phase 0 code is TypeScript so work can proceed. **Owner may reject** this ADR; if so, re-scaffold in the chosen stack before Phase 1 implementation.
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

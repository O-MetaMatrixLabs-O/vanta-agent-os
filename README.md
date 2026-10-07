# Vanta Agent OS

**Codename:** Vanta Agent OS  
**Owner:** MetaMatrix Labs LLC  
**Status:** Private / experimental — Phase 0 architecture scaffolding

Local-first, model-agnostic autonomous AI agent runtime inspired by modern agentic patterns (tool-using agents, MCP-native orchestration) **without** reproducing proprietary code, weights, or prompts.

> **Phase 0 delivers interfaces and docs; Phase 1 wires a local model.**

## Philosophy

- **Local-first** — prefer on-device / LAN models (e.g. Ollama on Raspberry Pi 5)
- **Model-agnostic** — providers behind a stable abstraction; swap without rewriting the core
- **MCP-native** — Model Context Protocol as the first-class tool boundary
- **Permission-aware** — the Permission Engine owns authorization; the model never self-authorizes
- **Bounded autonomy** — budgets, risk levels, HITL autonomy levels 0–4, dry-run
- **Explainable** — structured logs, correlation IDs, redaction by default
- **Recoverable** — task lifecycle with pause / retry / cancel; durable state in later phases
- **Extensible** — clear subsystem seams so the core does not become an unmaintainable monolith

## Hardware targets

| Priority | Target |
|----------|--------|
| Primary | Raspberry Pi 5 + Ollama |
| Secondary | Termux / Android clients |
| Future | Tab5 / Cardputer, web UI |

Ancestor note: an earlier “Vanta” experiment on Mistral via Termux is a **conceptual reference only** — this repo does not recreate it.

## Phase map (summary)

| Phase | Name | Status |
|-------|------|--------|
| 0 | Architecture | **In progress** (this commit) |
| 1 | Minimum Viable Agent | Planned |
| 2 | Tool System | Planned |
| 3 | Task Engine | Planned |
| 4 | Autonomous Loop | Planned |
| 5 | Memory | Planned |
| 6 | Model Routing | Planned |
| 7 | Background Agents | Planned |
| 8 | Multi-Agent | Planned (measure value first) |
| 9 | Device Ecosystem | Planned |
| 10 | Vanta Agent OS | Planned (stabilize core first) |

Full detail: [ROADMAP.md](./ROADMAP.md).

## How to run (placeholder)

Phase 0 has **no runnable agent**. Scaffold only:

```bash
git clone https://github.com/O-MetaMatrixLabs-O/vanta-agent-os.git
cd vanta-agent-os
cp .env.example .env   # edit locally; never commit secrets
npm install
npm test
npm run typecheck
```

Phase 1 will add a local model response path (Ollama) and then one MCP tool.

## Documentation index

| Doc | Purpose |
|-----|---------|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Target architecture & subsystems |
| [ROADMAP.md](./ROADMAP.md) | Phases 0–10 with success criteria |
| [PROJECT_STATE.md](./PROJECT_STATE.md) | Current phase, blockers, next actions |
| [DECISIONS.md](./DECISIONS.md) | ADR log |
| [AGENT_IDEAS.md](./AGENT_IDEAS.md) | Proposal inbox (not requirements) |
| [TODO.md](./TODO.md) | Checklists |
| [TESTING.md](./TESTING.md) | Test strategy |
| [DEVELOPMENT.md](./DEVELOPMENT.md) | Dev setup & conventions |
| [SECURITY.md](./SECURITY.md) | Reporting & permission model |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Contribution policy |
| [CHANGELOG.md](./CHANGELOG.md) | Release notes |

## License

Apache-2.0 — Copyright 2026 MetaMatrix Labs LLC. See [LICENSE](./LICENSE).

## Notice

This repository is **private and experimental**. Visibility must remain private unless the owner explicitly changes it. Do not commit secrets, API keys, or personal data.

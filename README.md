# Vanta Agent OS

**Codename:** Vanta Agent OS  
**Owner:** MetaMatrix Labs LLC  
**Status:** Private / experimental. Phase 1 is complete. Phase 2 (Task Engine, ADR-014) is in owner review.

Local-first, model-agnostic autonomous AI agent runtime inspired by modern agentic patterns (tool-using agents, MCP-native orchestration) **without** reproducing proprietary code, weights, or prompts.

> Phase 0 delivered interfaces and docs. **Phase 1 wires a local model (Ollama) and one read-only MCP tool through the Permission Engine, with a bounded single tool round.**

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
| 0 | Architecture | Complete |
| 1 | Minimum Viable Agent | **Implemented; in owner review** |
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

## How to run (Phase 1)

Requirements: Node.js 20+, and [Ollama](https://ollama.com) running locally or on your LAN (e.g. the Pi 5).

```bash
gh repo clone O-MetaMatrixLabs-O/vanta-agent-os && cd vanta-agent-os
npm install            # if Debian's npm 9.2 errors: npx npm@10 install
npm test               # hermetic; no Ollama required

# Pull a small tool-capable model (recommendation for Pi 5 8GB; see notes below)
ollama pull llama3.2           # 3B, supports tools (default VANTA_MODEL_NAME)
# alternative: ollama pull qwen2.5:3b

# Plain model response (A)
npm run vanta -- --no-tools "Say hello in one sentence."

# Default autonomy 0: the model's get_time request is NOT executed.
# Result: APPROVAL REQUIRED notice on stderr; the model is told approval is pending.
npm run vanta -- "What time is it in Tokyo? Use the get_time tool."

# One read-only MCP tool round (B): requires EXPLICIT elevation (risk 0 <= autonomy 1)
VANTA_AUTONOMY_LEVEL=1 npm run vanta -- "What time is it in Tokyo? Use the get_time tool."

# Options / env
VANTA_AUTONOMY_LEVEL=1 VANTA_MODEL_ENDPOINT=http://pi5.local:11434 VANTA_MODEL_NAME=qwen2.5:3b npm run vanta -- "time in UTC?"
npm run vanta -- --model qwen2.5:3b --endpoint http://127.0.0.1:11434 "..."
VANTA_LOG_LEVEL=warn npm run vanta -- "..."    # quieter stderr logs
```

Autonomy and risk are separate (ADR-012). At the default level 0, every tool call needs manual confirmation, and Phase 1 has no way to give it (IDEA-005). The answer goes to stdout and structured JSON logs go to stderr. For a compiled run, use `npm run build && node dist/cli.js "prompt"`.

## How to run tasks (Phase 2 Task Engine)

A task is a fixed JSON list of `tool` and `model` steps (see `examples/tasks/`). They run sequentially with configurable limits and are persisted under `$VANTA_DATA_DIR/tasks/<id>/`.

```bash
# Default autonomy 0: the first tool step stops the task in AWAITING_APPROVAL. Nothing executes (exit 3).
npm run vanta -- task run examples/tasks/time-pair.json

# Resume re-checks the CURRENT policy. Still autonomy 0 → stays AWAITING_APPROVAL, zero tool calls.
npm run vanta -- task resume <id>

# Running the process at autonomy 1 is a deliberate configuration change for the whole process,
# NOT a per-step approval (Phase 2 has no approval mechanism, IDEA-008). Under it, risk-0 steps run:
VANTA_AUTONOMY_LEVEL=1 npm run vanta -- task resume <id>
VANTA_AUTONOMY_LEVEL=1 npm run vanta -- task run examples/tasks/time-summary.json   # tool → model step

npm run vanta -- task status          # list tasks
npm run vanta -- task status <id>     # one task: steps, attempts, usage vs limits
npm run vanta -- task pause <id>      # cooperative pause at the next step boundary (works across processes)
```

- Ctrl-C cancels a running task. If a step on a tool that is not explicitly idempotent was in flight, the task becomes **BLOCKED** with `outcomeUnknown=true`. It is never retried or re-run, and human resolution is not yet supported (IDEA-009).
- Dry-run (`VANTA_DRY_RUN=true`, the default) simulates allowed tools with risk > 0. `task status` marks such tasks `[SIMULATED: contains dry-run steps that were NOT executed]`, marks the steps `SIMULATED (dry-run; not executed)`, and marks steps that consumed their output `input-from-simulated-step`.
- After a crash mid-write, the next `task resume` trims the unfinished last log line (recorded as `log_tail_repaired`) and continues. Corruption in the middle of a log is refused.
- Exit codes: COMPLETED 0, FAILED 1, AWAITING_APPROVAL 3, BLOCKED 4, PAUSED 5, CANCELLED 130. `task pause`: 0 requested/applied/no-op, 4 if recovery found BLOCKED, 6 invalid state. Any command: 7 if the lock is held by a live or unverifiable owner.
- Limits: `VANTA_TASK_MAX_ATTEMPTS_PER_STEP` (2), `VANTA_TASK_MAX_ATTEMPTS` (10), `VANTA_TASK_MAX_TOOL_CALLS` (10), `VANTA_TASK_MAX_DURATION_MS` (600000), `VANTA_TASK_MAX_STEPS` (20). See `.env.example`.
- `task pause <id>` is cooperative. If the task is running in another process, a pause *request* is persisted and applied at that process's next step boundary; an in-flight tool is never interrupted. If the owner has crashed, the task is recovered directly to PAUSED, or to BLOCKED if a dispatched non-idempotent step's outcome is unknown. CREATED, AWAITING_APPROVAL, BLOCKED and finished tasks are rejected (exit 6). Resume with `task resume <id>`.
- **Locks:** a crashed or `kill -9`'d owner's lock is reclaimed automatically only when provably stale: same host, and the pid is gone or was reused (Linux start time differs). Otherwise you get exit 7 and a message. Then, and only after confirming no process uses the task, delete `$VANTA_DATA_DIR/tasks/<id>/lock` and run `task resume`. On macOS, a reused pid is refused rather than guessed.
- Task data is plaintext local data. Retention, archival, and cleanup are not implemented yet (IDEA-012).

Model note: tool-calling quality varies a lot among small local models. `llama3.2` (3B) and `qwen2.5:3b` both support Ollama tool calling and fit comfortably in a Pi 5's 8 GB. Expect several seconds or more per response on the CPU. These are recommendations, not benchmarked results.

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

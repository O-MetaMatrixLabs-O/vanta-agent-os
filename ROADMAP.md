# Roadmap

Phases are sequential by dependency.

**Renumbering (2026-10-07, ADR-014 D1):** old 1 + old 2 (Tool System) → **Phase 1**; old 3 (Task Engine) → **Phase 2**; the number 3 is retired; 4–10 are unchanged.

Ideas in [AGENT_IDEAS.md](./AGENT_IDEAS.md) do **not** auto-enter a phase.

## Phase 0 — Architecture (**complete**)

Document target architecture, decisions, and interface skeleton. No runnable agent.

**Success criteria**

- [x] Root docs committed (README through DEVELOPMENT, SECURITY, etc.)
- [x] Architecture subsystems documented
- [x] Interface/stub code for core modules
- [x] Smoke tests pass
- [x] Repo remains private; no secrets committed

## Phase 1 — Minimum Viable Agent + Tool System foundation (**complete**, merged PR #1)

Local model response first, then one MCP tool. Bounded to a single tool round of at most 3 calls (ADR-011).

**Success criteria**

- [x] `ModelProvider` implementation for local Ollama (`OllamaProvider`, ADR-007)
- [x] Agent can produce a single non-tool text response end-to-end (`npm run vanta -- --no-tools "..."`)
- [x] One MCP server connected via gateway; one tool listed and callable under Permission Engine (`get_time`, LEVEL 0)
- [x] Autonomy default remains 0; dry-run supported
- [x] Tests cover happy path + permission deny (plus malformed arguments, tool failures, timeouts, tool-call cap)
- [ ] Verified by the owner against real Ollama on Raspberry Pi 5

Tool System foundation, folded into Phase 1 (formerly Phase 2; ADR-014 D1):

- [x] Risk LEVEL 0–4 enforced on all registered tools (plus unclassified → denied)
- [x] Permission decisions unit-tested across autonomy levels
- [x] Orchestrator fail-closed for unknown / denied tools
- [x] Dry-run path verified for write-class tools (test fixture only; no real write tool exists)
- [x] Integration tests with mock MCP server

## Phase 2 — Task Engine (**accepted; implementation in progress**, ADR-014)

Smallest viable engine for bounded, sequential, multi-step tasks defined in JSON. Includes persistence, recovery, cancellation, and configurable limits. Tool steps go only through the ToolOrchestrator and the Permission Engine.

**Success criteria**

- [ ] Explicit state machine (CREATED, EXECUTING, PAUSED, AWAITING_APPROVAL, BLOCKED, COMPLETED, FAILED, CANCELLED) with forbidden transitions enforced
- [ ] Append-only JSONL event log + atomic snapshot under `VANTA_DATA_DIR/tasks`; single-writer lock
- [ ] Tool steps (via orchestrator) and bounded model steps (one call, tools disabled); minimal `$fromStep` output reference
- [ ] Configurable limits enforced: attempts per step, attempts per task, tool calls per task, wall clock
- [ ] Cooperative cancellation (AbortSignal to the model fetch and the MCP call); interrupted non-idempotent step → BLOCKED with `outcomeUnknown`
- [ ] Crash recovery without auto-resume; no re-execution of unknown outcomes
- [ ] Autonomy 0 → AWAITING_APPROVAL with zero tool calls; resume re-evaluates the current policy
- [ ] CLI `task run | status | resume`; Ctrl-C cancels
- [ ] Owner review + merge; owner run on Pi 5

## Phase 3 — (retired)

The number 3 is retired. The old Phase 3 (Task Engine) became the new Phase 2 (ADR-014 D1). Phases 4–10 keep their numbers, so existing references stay valid.

## Phase 4 — Autonomous Loop (**planned**)

Bounded plan → execute → observe → evaluate loop.

**Success criteria**

- [ ] Loop respects step / token / duration / cost budgets
- [ ] No unbounded autonomy in CI
- [ ] HITL approval gates function at autonomy 0–3
- [ ] Recoverable failure paths documented and tested

## Phase 5 — Memory (**planned**)

Layered memory with persistence appropriate for Pi.

**Success criteria**

- [ ] Working / session / task / long-term / knowledge layers implemented at least as interfaces + one durable backend
- [ ] Episodic / semantic / preference / procedural kinds usable
- [ ] Resource usage acceptable on Raspberry Pi 5 class hardware
- [ ] Redaction on memory export paths

## Phase 6 — Model Routing (**planned**)

Multi-provider selection.

**Success criteria**

- [ ] Router selects by capability / locality / latency criteria
- [ ] At least two providers registerable (even if one is mock)
- [ ] Failover / error mapping via `ModelError`
- [ ] Agent Core remains provider-agnostic

## Phase 7 — Background Agents (**planned**)

Long-running or scheduled agent workers with the same permission model.

**Success criteria**

- [ ] Background tasks reuse Task Engine + Permission Engine
- [ ] Clear isolation from interactive session state
- [ ] Kill / pause controls and budget enforcement

## Phase 8 — Multi-Agent (**planned**; measure value)

Supervisor / specialist patterns — only if measured value justifies complexity.

**Success criteria**

- [ ] Written evaluation of value vs complexity before build
- [ ] If built: supervisor cannot bypass Permission Engine
- [ ] Clear identity separation per agent instance

## Phase 9 — Device Ecosystem (**planned**)

Clients and form factors beyond Pi host (Termux, future Tab5/Cardputer, web UI).

**Success criteria**

- [ ] Gateway contract stable for thin clients
- [ ] At least one secondary client path documented and demoable
- [ ] Resource / UX constraints per device documented

## Phase 10 — Vanta Agent OS (**planned**)

Stabilize core runtime before branding/productizing as full Agent OS.

**Success criteria**

- [ ] Core phases 1–6 (minimum) stable and documented
- [ ] Security & testing bars met for intended autonomy defaults
- [ ] Explicit go/no-go for public branding / packaging

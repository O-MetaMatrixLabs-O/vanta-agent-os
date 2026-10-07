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

Central coordinator. Accepts goals, creates tasks, runs bounded steps, consults the model for planning / tool-call proposals, and never executes tools without Permission Engine approval. Phase 0 exposes `AgentCore` interfaces and a `StubAgentCore` that throws until Phase 1+.

### Model Abstraction

`ModelProvider` interface: `generate`, optional `stream`, structured output, tool-call proposals, `capabilities()`, and typed `ModelError`. Implementations (Ollama first) arrive in Phase 1.

### Model Router

Selects a provider by capability, locality, latency, or cost. Stub in Phase 0; real routing in Phase 6. Keeps Agent Core free of provider-specific logic.

### MCP Gateway

First-class tool boundary via Model Context Protocol. Connect / disconnect servers, list tools, call tools. Maps MCP tools into the Tool Registry with risk metadata. Stub in Phase 0; first real connection in Phase 1.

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

Owns authorization. Inputs: tool risk, autonomy level, dry-run, task context, policy. Outputs: `allow` | `deny` | `require_approval`. **The model never self-authorizes.** See ADR-005.

### Tool Orchestrator

Lookup → permission → invoke (native or MCP). Fail closed on unknown tools or denied permissions. Dry-run returns simulated results without side effects.

### Task Manager lifecycle

Primary path:

`CREATED` → `PLANNING` → `AWAITING_APPROVAL` → `EXECUTING` → `OBSERVING` → `EVALUATING` → `COMPLETED`

Interrupt / terminal:

`FAILED` | `BLOCKED` | `PAUSED` | `CANCELLED` | `RETRYING`

Transitions are enforced in Phase 3. Phase 0 defines the enum and `Task` / `TaskBudget` shapes.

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

Global or per-invocation. Permission Engine may auto-allow dry-run; Orchestrator must not perform side effects. Default `VANTA_DRY_RUN=true` in `.env.example`.

### HITL autonomy LEVEL 0–4

| Level | Behavior |
|-------|----------|
| 0 | Confirm every tool call (default) |
| 1 | Auto-approve risk ≤ 0 |
| 2 | Auto-approve risk ≤ 1 |
| 3 | Auto-approve risk ≤ 2 |
| 4 | Full autonomy — not recommended for production |

Configured via `VANTA_AUTONOMY_LEVEL`.

## Design principles for growth

- Prefer small, testable modules with explicit interfaces.
- Promote ideas only through [AGENT_IDEAS.md](./AGENT_IDEAS.md) → owner decision → ADR / roadmap (ADR-006).
- Stabilize the core before branding / productizing as a full Agent OS (Phase 10).
- Optimize for Raspberry Pi 5 resource constraints: lazy loading, bounded memory, no unnecessary cloud deps.

## Phase 0 deliverable boundary

This phase ships **docs + TypeScript interfaces/stubs + smoke tests**. No real model calls, no real MCP connections, no autonomous loop.

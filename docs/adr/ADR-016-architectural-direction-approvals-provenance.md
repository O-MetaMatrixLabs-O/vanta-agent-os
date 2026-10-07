# ADR-016: Architectural direction: scoped approvals, provenance, audit (design direction)

- **Status:** **Accepted in principle 2026-10-07** by the owner. **Design direction only; NOT implemented.** Each item needs its own implementation ADR or phase approval.

## Concept separation (binding)

| Concept | Answers | Source |
|---|---|---|
| **Risk** | What can this tool do? | Local tool classification |
| **Autonomy** | How much may the system do on its own, by configuration? | Process configuration |
| **Approval** | Did a human authorize *this specific action*? | Owner action, bound to the action |
| **Provenance** | Where did this data or argument come from? | Recorded by the runtime |

**Increasing autonomy never implicitly increases authority beyond the configured risk policy, and is never an approval.**

## Direction

1. **Scoped Approvals: the next capability (design target; IDEA-008 APPROVED as the target).**
   - An approval is bound to **task ID, step ID, tool, argument hash, and policy context**.
   - **Any change to the action invalidates the approval**: different arguments, tool, step, or policy context.
   - Approvals are single-use and audited. They are never applicable to unknown or unclassified tools. The model can never create one.
2. **P1: General data/argument provenance (IDEA-016, approved in principle).**
   - Provenance must be **general**, not `$fromStep`-specific. Sources: user, static task definition, model output, tool output, memory, another agent, external/MCP.
   - The initial policy is conservative (e.g. model- or external-derived values flowing into risk ≥ 1 tools are denied or require a scoped approval). The exact policy will be decided with the implementation.
3. **P2: Authorization provenance / audit (IDEA-017, approved in principle).** For every execution, the system must be able to answer:
   - what ran;
   - under which policy;
   - which autonomy level;
   - which risk level;
   - whether, and which, human approval applied;
   - the actual arguments.
4. **P3: Redaction of persisted task data (IDEA-018): DEFERRED.**
   - Credentials should ideally **never enter task state or model context**.
   - Redaction is defense in depth, **not** the primary boundary.
5. **P4: Shared setup / single composition root (IDEA-019): APPROVED.** This is a **requirement before** MCP configuration (IDEA-006) or any Gateway/API interface.

## Sequence

1. Phase 2.1 (hardening).
2. Scoped Approvals, with P1/P2 as needed.
3. Bounded Autonomous Execution.
4. MCP configuration and the Gateway, placed by dependency after P4.

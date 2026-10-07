# ADR-015: Phase 2.1, Task Engine hardening (C1, C2, P5, P6)

- **Status:** Accepted 2026-10-07 by the owner (Matthew Marinelli); implemented on branch `phase-2.1-task-engine-hardening`.
- **Context:** the post-Phase-2 review (`docs/reviews/2026-10-07-post-phase-2-review.md`).
- **Principle:** make the Task Engine more durable, auditable, and truthful **without increasing authority or autonomy**. No permission, autonomy, or execution semantics change.

## C1: crash-safe event-log tail repair

- **Problem:** a crash mid-append leaves an unfinished final line. The next append was glued onto it, which produced a corrupt *middle* line and an unreadable task.
- **Decision:** when the lock owner acquires a task (`FileTaskStore.acquire`, only under the lock), the store trims **only** an unfinished final line. That is either the bytes after the last newline, or a newline-terminated final line that does not parse. The truncation is fsynced. The engine then records `log_tail_repaired { bytesRemoved, fragment (≤200 chars) }` before appending anything else.
- A corrupt line **in the middle** of the log is never trimmed and stays a hard failure (`TaskStoreError`): no execution.
- **Short writes are errors.** `writeAll` throws `ShortWriteError` if the byte count is less than expected, for event appends and snapshots; the lock file write is checked too. The write function is injectable for tests.
- Readers (`load`, `readEvents`, `task status`) never modify files.
- **Consequence:** an event that was torn by a crash is lost. This is safe because the event was never fsync-complete:
  - a torn `step_dispatched` means the request was never sent (ADR-014 A1 invariant);
  - a torn `step_finished` after dispatch means recovery sees "dispatched, no result" and goes to BLOCKED for non-idempotent steps (conservative).

## C2: wording drift (no behavior change)

- Stale "Phase 3" references were removed or corrected in ARCHITECTURE.md, `core/agent.ts`, `core/task.ts`, `tools/orchestrator.ts` and the smoke-test title.
- The Phase 1 CLI hint and the orchestrator's `approval_required` message now say that no approval mechanism exists. Changing autonomy is a deliberate whole-process **configuration** change, **not** an approval.

## P5: model-step log linkage

- `TurnOptions.logContext { taskId, stepId, attempt }` is an additive option and is log-only.
- The engine passes it for every model-step attempt. Every log record of that turn carries the top-level `taskId`, `stepId` and `attempt` fields (`StructuredLog` gains these optional fields).

## P6: dry-run simulation marker

- A dry-run-simulated tool step remains `SUCCEEDED`; the dry-run semantics are unchanged.
- It now records `simulated: true`: on the `step_finished` event, the step record, and a task-level `simulated: true`.
- A tool step whose `$fromStep` input came from a simulated step records `usedSimulatedInput: true`.
- `task status` shows `[SIMULATED: contains dry-run steps that were NOT executed]` on the task, `SIMULATED (dry-run; not executed)` on the step, and `input-from-simulated-step` on consumers.
- **Judgment call:** consuming a simulated output is **marked, not refused**. That keeps this a visibility change rather than a new restriction. Refusing it could be considered alongside general provenance (IDEA-016).

## Not changed

Permission Engine, autonomy levels, approval behavior, idempotency, retry/cancel/pause semantics, MCP, and config surface.

# Security Policy

## Reporting

Report security issues **privately** to the repository owner (MetaMatrix Labs LLC / Matthew Marinelli).

- Do **not** open public issues with exploit details, credentials, or unredacted logs.
- Do **not** attach `.env` files, tokens, private keys, or session cookies.
- Prefer a private channel (direct message / email as designated by the owner).

## No secrets in issues or commits

- Never paste API keys, OAuth tokens, passwords, or private keys into issues, PRs, or commit messages.
- Use `.env` locally (see `.env.example`); `.env` is gitignored.
- If a secret is accidentally committed, rotate it immediately and treat history as compromised.

## Permission model overview

Vanta Agent OS separates **capability** from **authorization**:

1. **Tool Registry** — catalogs tools with risk **LEVEL 0–4** (read → write → destructive → external → high-impact).
2. **Permission Engine** — evaluates every tool invocation against autonomy level, dry-run, and policy. **The model never self-authorizes.**
3. **Autonomy LEVEL 0–4, separate from risk** (ADR-012, revised 2026-10-07). The default `0` requires **manual confirmation for every tool call, regardless of risk**. Phase 1 cannot grant approval, so such calls return `approval_required` and are not executed. At autonomy N ≥ 1, classified tools with risk ≤ N are allowed and risk > N is denied. Unknown or unclassified tools are denied at every level.
4. **Allow/deny lists**: `VANTA_TOOL_DENYLIST` always wins. When `VANTA_TOOL_ALLOWLIST` is set, it restricts tools further.
5. **Local risk classification**: MCP server annotations (e.g. `readOnlyHint`) are never trusted for authorization. Unclassified MCP tools are denied outright.
6. **Dry-run**: simulates allowed tools with risk > 0 without side effects (default on). It never bypasses policy.
7. **Order of checks**: permission comes first, then the arguments are validated against the tool's JSON Schema, then the tool executes. Nothing reaches a tool without an `allow` decision, and valid arguments never imply authorization (ADR-012 pipeline addendum; test [P5]).
8. **Safety classes** — read / write / destructive / external actions are distinguished in architecture and tests.

## Redaction expectations

- Logs must redact secret-looking fields (`api_key`, `token`, `password`, `authorization`, etc.).
- Observability exports for debugging must be reviewed before sharing.
- Crash dumps and CI artifacts must not contain live credentials.

## Scope

At the default autonomy 0, Phase 1 executes **no** tools. With explicit elevation (`VANTA_AUTONOMY_LEVEL=1`), it executes exactly one kind of tool: the in-repo, read-only `get_time` MCP server, spawned over stdio with the SDK's minimal environment. It has no network tools and no autonomous loop, and each turn is limited to 2 model calls and 3 tool calls. Tool results reach the model as data, and the system prompt tells the model not to follow instructions inside them. That is a mitigation, not a guarantee (see IDEA-007). Security controls deepen in later phases.

**Phase 2 Task Engine (ADR-014):**
- Tool steps go only through the ToolOrchestrator, so the permission → validation → execution order is unchanged. Permission is re-evaluated on every attempt, every resume, and after recovery.
- There is no approval mechanism. Raising `VANTA_AUTONOMY_LEVEL` is a deliberate configuration change for the whole process, not per-step approval.
- Steps are never auto-retried or re-executed unless explicitly declared idempotent. Idempotency is never inferred from risk. An interrupted non-idempotent step makes the task BLOCKED with `outcomeUnknown: true`.
- Limits (attempts, tool calls, wall clock) are clamped to hard bounds and snapshotted per task.
- `outcomeUnknown: true` means "The system cannot establish whether an external side effect occurred." It is set only when a non-idempotent call was **dispatched** (a durable `step_dispatched` checkpoint is written before the request is sent) and no result was established. Pre-dispatch failures are known failures. **Invariant:** the 'sent' checkpoint must be durably persisted before the external request is initiated, and if it cannot be durably persisted the external request MUST NOT be sent.
- **Single-writer lock:** an O_EXCL lock with owner pid, hostname, process start time and a random ownerId. It is reclaimed only when provably stale (same host, and the pid is dead or was reused). Other hosts, EPERM, and unknown liveness or start time are refused, and age is never a criterion. The reclaim is race-checked and audited (`lock_reclaimed`). Locks are released only by their owner. See ADR-014 addendum A3 for platform limits.
- **Pause** never aborts an in-flight step. The cross-process request is a separate control file, so the event log stays single-writer.
- Task data under `VANTA_DATA_DIR/tasks` holds tool outputs in plaintext. Treat the directory as sensitive local data; retention and cleanup are deferred (IDEA-012).

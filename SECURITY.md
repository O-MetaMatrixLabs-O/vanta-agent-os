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

At the default autonomy 0, Phase 1 executes **no** tools. With explicit elevation (`VANTA_AUTONOMY_LEVEL=1`), it executes exactly one kind of tool: the in-repo, read-only `get_time` MCP server, spawned over stdio with the SDK's minimal environment. It has no network tools and no autonomous loop, and each turn is limited to 2 model calls and 3 tool calls. Tool results reach the model as data, and the system prompt tells the model not to follow instructions inside them. That is a mitigation, not a guarantee (see IDEA-007). Security controls deepen in Phases 2–4.

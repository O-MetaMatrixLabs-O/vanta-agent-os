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
3. **Autonomy LEVEL 0–4**: a tool is auto-allowed only when its risk ≤ the autonomy level. The default `0` auto-allows read-only LEVEL 0 tools only. Higher-risk calls require approval, which Phase 1 cannot grant, so they are not executed (ADR-012).
4. **Allow/deny lists**: `VANTA_TOOL_DENYLIST` always wins. When `VANTA_TOOL_ALLOWLIST` is set, it restricts tools further.
5. **Local risk classification**: MCP server annotations (e.g. `readOnlyHint`) are never trusted for authorization. Unclassified MCP tools default to LEVEL 4.
6. **Dry-run**: simulates allowed tools with risk > 0 without side effects (default on). It never bypasses policy.
7. **Argument validation**: model-proposed arguments are validated against the tool's JSON Schema before any permission check or execution.
8. **Safety classes** — read / write / destructive / external actions are distinguished in architecture and tests.

## Redaction expectations

- Logs must redact secret-looking fields (`api_key`, `token`, `password`, `authorization`, etc.).
- Observability exports for debugging must be reviewed before sharing.
- Crash dumps and CI artifacts must not contain live credentials.

## Scope

Phase 1 executes exactly one kind of tool: the in-repo, read-only `get_time` MCP server, spawned over stdio with the SDK's minimal environment. It has no network tools and no autonomous loop, and each turn is limited to 2 model calls and 3 tool calls. Tool results reach the model as data, and the system prompt tells the model not to follow instructions inside them. That is a mitigation, not a guarantee (see IDEA-007). Security controls deepen in Phases 2–4.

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
3. **HITL autonomy LEVEL 0–4** — higher levels auto-approve only up to a matching risk ceiling; default is `0` (confirm all).
4. **Dry-run** — simulate without side effects; default on until Phase 1+ operators opt out intentionally.
5. **Safety classes** — read / write / destructive / external actions are distinguished in architecture and tests.

## Redaction expectations

- Logs must redact secret-looking fields (`api_key`, `token`, `password`, `authorization`, etc.).
- Observability exports for debugging must be reviewed before sharing.
- Crash dumps and CI artifacts must not contain live credentials.

## Scope

Phase 0 ships interfaces and stubs only — no network tool execution, no autonomous loops. Security controls deepen in Phases 2–4 as tools and autonomy land.

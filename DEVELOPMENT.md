# Development

## Clone & setup

```bash
gh repo clone O-MetaMatrixLabs-O/vanta-agent-os
cd vanta-agent-os
cp .env.example .env   # edit locally; never commit .env
npm install
npm test
npm run typecheck
```

Requirements: **Node.js 20+** (see ADR-003 — Proposed). npm is the default package manager for Phase 0.

## Conventions

- **TypeScript strict** — no implicit `any`; explicit interfaces at subsystem boundaries.
- **ESM** — `"type": "module"`; use `.js` extensions in relative imports.
- **No secrets in git** — use `.env`; rotate if leaked.
- **Fail closed** — unknown tools and denied permissions do not execute.
- **Docs with code** — behavior changes update ARCHITECTURE / ADR / CHANGELOG as appropriate.

## Branch strategy

- `main` is the integration branch (treat as protected conceptually; owner merges).
- Feature branches: `phase-N/short-description` or `docs/short-description`.
- Prefer small PRs; link ADRs / idea IDs.

## Adding documentation

- Architecture changes → update `ARCHITECTURE.md` and add/adjust an ADR in `DECISIONS.md`.
- Phase progress → `ROADMAP.md` checkboxes + `PROJECT_STATE.md` + `CHANGELOG.md`.
- New config keys → `.env.example` + `src/config/schema.ts` + DEVELOPMENT note.

## Adding ADRs

1. Append the next `ADR-NNN` entry in `DECISIONS.md`.
2. Status starts as `Proposed` unless owner already accepted.
3. Reference the ADR from PRs and ROADMAP when it affects sequencing.

## Adding ideas

1. Copy the field template in `AGENT_IDEAS.md`.
2. Leave `Status: PROPOSED` and `Owner decision:` empty.
3. Do **not** implement until promoted (ADR-006).

## License note

Apache-2.0 is the current license (ADR-002). If an alternative is preferred later, record a superseding ADR and update LICENSE / README / package.json.

## Phase 0 vs Phase 1

Phase 0 = interfaces + docs. Do not add real model HTTP clients or MCP connections until Phase 1 kickoff after ADR-003 confirmation.

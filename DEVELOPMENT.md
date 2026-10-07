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

Requirements: **Node.js 20+** (ADR-003, accepted). npm is the package manager. Use **npm ≥10** when adding or upgrading dependencies (`npx npm@10 install <pkg>`), because Debian's npm 9.2 hits an arborist bug (ADR-013). Runtime dependencies are pinned exactly.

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

## Layout & dependency rules (Phase 1)

- `src/cli.ts` is the composition root. It is the only place (besides the `src/index.ts` re-export) that may import concrete providers such as `model/providers/ollama.ts`.
- `src/core/runtime.ts` depends on the `ModelProvider`, `ToolRegistry`, and `ToolOrchestrator` interfaces only.
- `src/tools/permissions.ts` imports only `core/types` (and optionally `core/task`).
- `tests/architecture.test.ts` enforces these rules. Keep it green.
- New MCP servers need a local risk classification per tool. Unclassified tools are always denied (ADR-012).
- Autonomy defaults to 0, where every tool call needs approval. Tests that need execution must elevate explicitly inside the test.
- Each user turn is bounded: ≤2 model calls, ≤3 tool calls (ADR-011). Do not add loops before Phase 4.

## Scripts

| Script | Purpose |
|---|---|
| `npm run vanta -- "prompt"` | Run the CLI from source (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` / run compiled CLI |
| `npm test` | Hermetic test suite |
| `npm run test:live` | Opt-in live Ollama tests (`VANTA_LIVE_OLLAMA=1`) |
| `npm run typecheck` | Type-check src and tests |

No linter is configured yet.

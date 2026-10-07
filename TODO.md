# TODO

## Phase 0 — Architecture (completing)

- [x] Create private repo scaffolding
- [x] README, LICENSE (Apache-2.0), SECURITY, CONTRIBUTING, CHANGELOG
- [x] ARCHITECTURE, ROADMAP, PROJECT_STATE, DECISIONS, AGENT_IDEAS
- [x] TODO, TESTING, DEVELOPMENT
- [x] `.gitignore`, `.env.example` (placeholders only)
- [x] TypeScript interface skeleton (`src/**`)
- [x] Smoke tests (`npm test`)
- [ ] Owner confirms ADR-003 (TypeScript) — **awaiting**
- [ ] Mark Phase 0 complete in PROJECT_STATE after owner ack

## Phase 1 — next steps (do not start implementation until Phase 0 closed)

- [ ] Implement Ollama (or local) `ModelProvider`
- [ ] Wire minimal CLI / entry to single text response
- [ ] Connect one MCP server via `McpGateway`
- [ ] Register one MCP tool; invoke only through Permission Engine
- [ ] Integration test with mock MCP server
- [ ] Keep `VANTA_AUTONOMY_LEVEL=0` default; document dry-run usage
- [ ] Update CHANGELOG / PROJECT_STATE / ROADMAP checkboxes

## Parking lot

- Ideas remain in AGENT_IDEAS.md — do not move here until approved

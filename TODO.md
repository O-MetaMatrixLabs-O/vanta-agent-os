# TODO

## Phase 0 — Architecture (complete)

- [x] Root docs, LICENSE, ADR log, idea inbox
- [x] TypeScript interface skeleton + smoke tests
- [x] Owner confirmed ADR-003 (TypeScript + Node 20+ + Vitest), 2026-10-06

## Phase 1 — Minimum Viable Agent (implemented; awaiting owner review)

- [x] `OllamaProvider` implementing `ModelProvider` (`/api/chat`, injected fetch, `ModelError` normalization)
- [x] Thin CLI (`npm run vanta -- "prompt"`) for a single text response
- [x] `SdkMcpGateway` (connect / listTools / callTool / close; stdio + injected transport)
- [x] In-repo read-only MCP tool `get_time` (LEVEL 0), registered with local risk
- [x] JSON Schema argument validation (ajv)
- [x] Deterministic `PolicyPermissionEngine` (deny/allow lists, risk vs autonomy)
- [x] `DefaultToolOrchestrator` (identify → permission → validate → execute with timeout → normalize)
- [x] Bounded runtime: ≤2 model calls, ≤3 tool calls per turn
- [x] Structured logging with redaction
- [x] Hermetic tests for all 6 required cases + architecture boundaries
- [x] ADR-007 to ADR-013; docs updated
- [ ] Owner review + merge of PR `phase-1-vertical-slice`
- [ ] Owner run against real Ollama on Raspberry Pi 5 (`npm run test:live` optional)

## Phase 2 — Tool System (blocked on owner go-ahead)

- Do not start until the owner approves Phase 2 scope.

## Parking lot

- Ideas remain in AGENT_IDEAS.md (IDEA-001 to IDEA-007); do not move them here until approved.

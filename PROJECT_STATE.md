# Project State

**Last updated:** 2026-10-06 (America/Chicago)

## Current phase

**Phase 1 — Minimum Viable Agent:** implemented on branch `phase-1-vertical-slice` and awaiting owner review (PR to `main`; not merged).

Phase 0 is complete. ADR-003 (TypeScript + Node 20+ + Vitest) was accepted by the owner on 2026-10-06.

## What works

- **A) Plain response:** user → `VantaRuntime` → `ModelProvider` (`OllamaProvider`, `/api/chat`) → answer.
- **B) One tool round:** user → runtime → model proposes `get_time` → orchestrator (schema validation → Permission Engine → MCP execution with timeout) → result → model (no tools) → answer.
- In-repo read-only MCP server `vanta-time`, exposing `get_time` (LEVEL 0), spawned over stdio.
- Deterministic permission policy: denylist > allowlist > risk ≤ autonomy. Default autonomy 0 auto-allows LEVEL 0 only.
- Structured JSON logs on stderr with redaction. Fields: timestamp, sessionId, turnId, model, tool, redacted args, permission decision/reason, status, latency, error.
- Thin CLI: `npm run vanta -- "prompt"`.

## How to run

```bash
npm install                  # use npx npm@10 install if Debian npm 9.2 errors (ADR-013)
npm test                     # hermetic; no Ollama needed
npm run typecheck
ollama pull llama3.2         # or qwen2.5:3b, see README
npm run vanta -- --no-tools "Say hello in one sentence."
npm run vanta -- "What time is it in Tokyo? Use the get_time tool."
```

## Test results (2026-10-06)

- `npm test`: 8 files (7 passed, 1 skipped); **40 tests passed**. The 2 skipped tests are opt-in live Ollama tests (`VANTA_LIVE_OLLAMA=1`).
- `npm run typecheck`: clean (src + tests).
- `npm audit`: 0 vulnerabilities.
- The CLI was smoke-tested end to end against a local mock Ollama HTTP server: plain answer, tool success, denylist denial, and unreachable endpoint (exit 2).
- Not yet run against real Ollama on Raspberry Pi 5.

## Known limitations

- Only one tool round per turn (≤3 calls, ≤2 model calls). There is no multi-step reasoning by design.
- `require_approval` cannot be granted yet (no approval channel), so tools above the autonomy level never run.
- There is no streaming, no conversation history across CLI invocations, and no persistence or memory.
- Tool-call quality depends on the local model. Small models may skip tools or hallucinate arguments; validation catches the malformed cases.
- Tool output is passed to the model as data. Prompt injection via tool output is mitigated only by the system prompt (IDEA-007).
- The MCP SDK is pinned to the v1 line (1.32.1); a v2 migration is proposed (IDEA-004).
- Debian's npm 9.2 cannot add these dependencies (arborist bug); use npm ≥10.

## Blockers

- None technical. Phase 1 merge awaits owner review.

## Next actions

1. Owner reviews and merges the Phase 1 PR, and runs it against real Ollama on the Pi 5.
2. Owner decides on the new PROPOSED ideas (IDEA-004 to IDEA-007).
3. **Phase 2 (Tool System) starts only after explicit owner go-ahead.**

## Notes

- Ideas in `AGENT_IDEAS.md` are **not** active requirements.
- Do not promote scope silently across phases (ADR-006).

# Project State

**Last updated:** 2026-10-07 (America/Chicago)

## Current phase

**Phase 1 — Minimum Viable Agent:** **approved for merge by the owner (2026-10-07)**, awaiting merge by the owner. Branch `phase-1-vertical-slice`, PR #1. **Phase 2 has not started.**

Phase 0 is complete. ADR-003 (TypeScript + Node 20+ + Vitest) was accepted by the owner on 2026-10-06. **ADR-012 was revised on 2026-10-07** after the owner rejected the first version: risk and autonomy are now separate, and autonomy 0 requires approval for every tool call. **Phase 2 has not started.**

## What works

- **A) Plain response:** user → `VantaRuntime` → `ModelProvider` (`OllamaProvider`, `/api/chat`) → answer.
- **B) One tool round:** user → runtime → model proposes `get_time` → orchestrator (Permission Engine → schema validation → MCP execution with timeout) → result → model (no tools) → answer.
  - At the default autonomy 0, the call returns `approval_required` (AWAITING_APPROVAL) and is **not executed**. The CLI prints an APPROVAL REQUIRED notice.
  - With explicit `VANTA_AUTONOMY_LEVEL=1`, `get_time` (risk 0) executes.
- In-repo read-only MCP server `vanta-time`, exposing `get_time` (LEVEL 0), spawned over stdio.
- Deterministic permission policy (ADR-012 rev.): unknown → deny; denylist/allowlist; unclassified → deny; autonomy 0 → approval required; risk ≤ N → allow; risk > N → deny.
- Structured JSON logs on stderr with redaction. Fields: timestamp, sessionId, turnId, model, tool, redacted args, permission decision/reason, status, latency, error.
- Thin CLI: `npm run vanta -- "prompt"`.

## How to run

```bash
npm install                  # use npx npm@10 install if Debian npm 9.2 errors (ADR-013)
npm test                     # hermetic; no Ollama needed
npm run typecheck
ollama pull llama3.2         # or qwen2.5:3b, see README
npm run vanta -- --no-tools "Say hello in one sentence."
npm run vanta -- "What time is it in Tokyo? Use the get_time tool."                          # autonomy 0 → APPROVAL REQUIRED, not executed
VANTA_AUTONOMY_LEVEL=1 npm run vanta -- "What time is it in Tokyo? Use the get_time tool."   # explicit elevation → runs
```

## Test results (2026-10-07)

- `npm test`: 9 files (8 passed, 1 skipped); **51 tests passed**. The 2 skipped tests are opt-in live Ollama tests (`VANTA_LIVE_OLLAMA=1`).
- `npm run typecheck`: clean (src + tests).
- `npm audit`: 0 vulnerabilities.
- The CLI was smoke-tested end to end against a local mock Ollama HTTP server: plain answer, tool success, denylist denial, and unreachable endpoint (exit 2) on 2026-10-06. On 2026-10-07 it was re-checked at autonomy 0 (approval required, not executed) and autonomy 1 (get_time runs).
- A mutation check confirmed the policy tests fail when autonomy 0 is weakened to auto-allow risk-0 tools.
- Not yet run against real Ollama on Raspberry Pi 5.

## Known limitations

- Only one tool round per turn (≤3 calls, ≤2 model calls). There is no multi-step reasoning by design.
- There is no interactive approval yet (IDEA-005). At the default autonomy 0, **no tool ever runs**; running `get_time` requires explicit `VANTA_AUTONOMY_LEVEL=1`.
- There is no streaming, no conversation history across CLI invocations, and no persistence or memory.
- Tool-call quality depends on the local model. Small models may skip tools or hallucinate arguments; validation catches the malformed cases.
- Tool output is passed to the model as data. Prompt injection via tool output is mitigated only by the system prompt (IDEA-007).
- The MCP SDK is pinned to the v1 line (1.32.1); a v2 migration is proposed (IDEA-004).
- Debian's npm 9.2 cannot add these dependencies (arborist bug); use npm ≥10.

## Blockers

- None. Revised ADR-012 is approved. On 2026-10-07 a pipeline-ordering clarification was added (identify → permission/risk → authorization decision → validation → execution). At autonomy 0, malformed requests return `approval_required`, not `invalid_arguments`. Phase 1 awaits the owner's merge.

## Next actions

1. Owner merges PR #1 and runs it against real Ollama on the Pi 5.
2. Owner decides on the new PROPOSED ideas (IDEA-004 to IDEA-007).
3. **Phase 2 (Tool System) starts only after explicit owner go-ahead.**

## Notes

- Ideas in `AGENT_IDEAS.md` are **not** active requirements.
- Do not promote scope silently across phases (ADR-006).

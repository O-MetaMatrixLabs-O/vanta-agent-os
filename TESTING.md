# Testing Strategy

## Goals

- Prove interfaces and safety boundaries early.
- Never run unbounded autonomy in CI.
- Stay friendly to Raspberry Pi 5 resource limits.

## Layers

### Unit

- **Permission Engine** — allow / deny / require_approval across autonomy levels and dry-run.
- **Tool Registry** — registration, lookup, risk filtering (LEVEL 0–4).
- **Redaction** — secret-looking keys scrubbed from log fields.
- **Config** — defaults favor autonomy 0 and dry-run.
- **Task status enums** — lifecycle constants stable.

### Integration

- **MCP with mock server** — list tools / call tool without real network side effects (Phase 1+).
- **Orchestrator path** — registry → permission → stub/mock invoke.
- Prefer in-process mocks over live Ollama in CI; optional manual Pi job later.

### Dry-run tests

- Write / destructive tools under `dryRun: true` must not touch the filesystem or network.
- Assert orchestrator / providers honor the flag.

### Autonomy in CI

- CI sets `VANTA_AUTONOMY_LEVEL=0` and `VANTA_DRY_RUN=true`.
- No tests that enable autonomy 4 or open-ended loops.
- Budget-enforcement tests (Phase 4) use tiny `maxSteps` / `maxDurationMs`.

### Pi constraints

- Avoid huge fixtures and heavyweight model downloads in default `npm test`.
- Mark optional resource-heavy suites so they can run on-device selectively.
- Prefer deterministic fakes for embeddings / long-term memory until Phase 5.

## Commands

```bash
npm install
npm test            # hermetic: mocked Ollama HTTP + in-repo MCP server; no network
npm run typecheck   # src + tests
VANTA_LIVE_OLLAMA=1 VANTA_MODEL_NAME=llama3.2 npm run test:live   # optional, real Ollama
```

## Phase 1 test map

| Required case | Test (file › name) |
|---|---|
| 1. Successful local model interaction | `ollama-provider.test.ts` › *sends the expected /api/chat request and normalizes the reply* (plus tool-call parsing, history serialization, error normalization, timeout) |
| 2. MCP tool discovery | `mcp-discovery.test.ts` › *enumerates in-repo server tools into the registry with schema + risk (in-memory transport)*; *spawns the in-repo server over stdio and discovers get_time*; *assigns LEVEL 4 to MCP tools without a local classification* |
| 3. Authorized tool execution (explicit elevation) | `runtime-tools.test.ts` › *[3] authorized tool execution…*; *[3b] full slice through OllamaProvider wire format* |
| 4. Denied / unauthorized | `runtime-tools.test.ts` › *[4] denied tool: not on allowlist…*; *[4b] unclassified MCP tool → DENIED*; *[4c] … unknown tool name is DENIED* |
| 5. Malformed arguments | `runtime-tools.test.ts` › *[5] malformed tool arguments…* (wrong type and non-object args) |
| 6. Tool failure handling | `runtime-tools.test.ts` › *[6] … MCP isError*, *tool handler throws inside MCP server*, *executor throws (native)*, *timeout* |
| Core independent of Ollama | `architecture.test.ts` (import boundaries) + `runtime-tools.test.ts` › *[A] plain model response… (fake provider)* |
| Bounded round | `runtime-tools.test.ts` › *enforces the hard cap…* |

### Owner permission policy tests (ADR-012 rev. 2026-10-07): `tests/permission-policy.test.ts`

| Owner requirement | Test |
|---|---|
| P1. Autonomy 0 + risk-0 `get_time` → APPROVAL_REQUIRED, not executed | *[P1] autonomy 0 + risk-0 get_time → APPROVAL_REQUIRED (AWAITING_APPROVAL), NOT executed, fed back to model* |
| P2. Explicit elevation (autonomy 1) → `get_time` executes | *[P2] explicitly elevated autonomy 1 → risk-0 get_time executes* |
| P3. Risk above autonomy → DENIED | *[P3] risk above autonomy (write_file risk 2 at autonomy 1) → DENIED, NOT executed* |
| P4. Unknown/unclassified → DENIED, incl. elevated | *[P4] … autonomy 0 / 1 / 4: unknown name and unclassified MCP tool are denied, never executed* |
| P5. Permission before execution | *[P5] allowed call: permission evaluated and recorded, THEN executor invoked*; *approval-required / denied calls: … executor has ZERO calls*; *permission precedes schema validation…* |

The full decision table is covered in `tests/permissions.test.ts`. [P5] also pins the documented pipeline ordering (ADR-012 addendum): at autonomy 0, malformed arguments return `approval_required` because validation only runs after authorization.

**Elevation in tests:** the shared harness defaults to autonomy 0, the same as production. Tests that need a tool to execute pass `{ policy: { autonomyLevel: 1 } }` explicitly, with a comment. Production defaults are never changed to make tests pass.

Test-only MCP fixtures (`tests/fixtures/faulty-server.ts`) supply deliberately failing and slow tools. They are never shipped in `src/`.

## Future

- Coverage gates on `permissions.ts` / `registry.ts` once implementation thickens.
- Contract tests for MCP JSON-RPC shapes against the official SDK.

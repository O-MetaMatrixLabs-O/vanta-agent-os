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

## Commands (Phase 0)

```bash
npm install
npm test
npm run typecheck
```

## Future

- Coverage gates on `permissions.ts` / `registry.ts` once implementation thickens.
- Contract tests for MCP JSON-RPC shapes against the official SDK.

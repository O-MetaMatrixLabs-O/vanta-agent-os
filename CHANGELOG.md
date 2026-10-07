# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once releases begin.

## [Unreleased]

### Added — Phase 1 (Minimum Viable Agent)

- `OllamaProvider` (`src/model/providers/ollama.ts`): `/api/chat` with tools, injectable fetch, normalized `ModelError` codes.
- `SdkMcpGateway` (`src/mcp/client.ts`) on `@modelcontextprotocol/sdk` 1.32.1: stdio or injected transport, tool discovery into the registry with locally assigned risk (unclassified → LEVEL 4), callTool, close.
- In-repo read-only MCP server `vanta-time` exposing `get_time` (LEVEL 0).
- `AjvArgumentValidator`: JSON Schema validation of tool arguments before permission and execution.
- `PolicyPermissionEngine`: deterministic denylist > allowlist > risk ≤ autonomy policy with rule ids and reasons.
- `DefaultToolOrchestrator`: structured results for success, tool_error, timeout, denied, approval_required, invalid_arguments, unknown_tool, dry_run_simulated, and skipped.
- `VantaRuntime`: one bounded tool round (≤2 model calls, ≤3 tool calls per turn).
- Structured logger with recursive redaction and a stderr JSON sink; thin CLI `npm run vanta`.
- New config keys: `VANTA_TOOL_ALLOWLIST`, `VANTA_TOOL_DENYLIST`, `VANTA_TOOL_TIMEOUT_MS`, `VANTA_MODEL_TIMEOUT_MS`, `VANTA_MAX_TOOL_CALLS`.
- Tests: provider, MCP discovery (in-memory + stdio), authorized/denied/malformed/failure/timeout paths, cap, dry-run, policy, redaction, architecture import boundaries; opt-in live Ollama test.
- ADR-007 to ADR-013. IDEA-004 to IDEA-007 (PROPOSED).

### Changed

- ADR-003 accepted (TypeScript + Node 20+ + Vitest).
- Autonomy semantics clarified: level N auto-allows risk ≤ N, so level 0 auto-allows read-only tools (ADR-012, supersedes the Phase 0 HITL table).
- Dry-run no longer auto-allows in the Permission Engine. It simulates allowed tools with risk > 0.
- Vitest 2 → 4.1.11 (Node 20 compatible; clears audit findings). Runtime dependencies are pinned exactly.

### Removed

- Phase 0 stubs `StubPermissionEngine`, `StubToolOrchestrator`, `StubMcpGateway` (replaced by real implementations).

## [Phase 0] - 2026-10-06

### Added

- Phase 0 architecture scaffolding: root documentation set (README, ARCHITECTURE, ROADMAP, PROJECT_STATE, DECISIONS, AGENT_IDEAS, TODO, TESTING, DEVELOPMENT, SECURITY, CONTRIBUTING, CHANGELOG).
- Apache-2.0 LICENSE (Copyright 2026 MetaMatrix Labs LLC).
- TypeScript interface skeleton (`src/`) for Agent Core, Task lifecycle, Model Provider/Router, Tool Registry, Permission Engine, Tool Orchestrator, MCP Gateway, Memory types, Observability/redaction, and Config schema.
- Vitest smoke tests proving harness, config defaults, redaction, registry risk filter, and permission stub behavior.
- `.env.example` and `.gitignore` (no real credentials).

### Notes

- No runnable autonomous agent yet. Phase 1 will wire a local model response, then one MCP tool.

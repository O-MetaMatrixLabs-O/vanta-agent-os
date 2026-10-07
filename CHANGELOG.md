# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once releases begin.

## [Unreleased]

### Added

- Phase 0 architecture scaffolding: root documentation set (README, ARCHITECTURE, ROADMAP, PROJECT_STATE, DECISIONS, AGENT_IDEAS, TODO, TESTING, DEVELOPMENT, SECURITY, CONTRIBUTING, CHANGELOG).
- Apache-2.0 LICENSE (Copyright 2026 MetaMatrix Labs LLC).
- TypeScript interface skeleton (`src/`) for Agent Core, Task lifecycle, Model Provider/Router, Tool Registry, Permission Engine, Tool Orchestrator, MCP Gateway, Memory types, Observability/redaction, and Config schema.
- Vitest smoke tests proving harness, config defaults, redaction, registry risk filter, and permission stub behavior.
- `.env.example` and `.gitignore` (no real credentials).

### Notes

- No runnable autonomous agent yet. Phase 1 will wire a local model response, then one MCP tool.

# Contributing

## Owner-only (current)

Until collaborators are explicitly invited, this repository is **owner-maintained** by MetaMatrix Labs LLC (Matthew Marinelli). External PRs are not expected.

## Ideas → AGENT_IDEAS.md

New capabilities, clients, or experiments start as **proposals**, not commits to scope:

1. Add an entry to [AGENT_IDEAS.md](./AGENT_IDEAS.md) with all required fields.
2. Leave `Status: PROPOSED` and `Owner decision:` empty.
3. Do **not** implement proposed ideas until the owner promotes them into the roadmap / ADR / TODO.

Silent scope promotion from ideas into the active phase is forbidden (see ADR-006).

## When collaborators exist

Expected PR hygiene:

- Branch from `main`; keep PRs focused and small.
- Update docs / ADRs when behavior or architecture changes.
- Include or update tests for permission, registry, and MCP boundaries.
- Never commit secrets; use `.env.example` for new config keys.
- Link related idea IDs or ADRs in the PR description.
- Await owner review before merge.

## Code of conduct (minimal)

Be respectful, assume good intent, and prioritize safety / recoverability of the agent runtime.

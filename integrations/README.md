# Agent integrations

| Directory | What | Phase |
| --- | --- | --- |
| `claude-plugin/` | Claude Code plugin: Stop hook, `/wouldfail:check` skill | 8 |
| `claude-settings/` | Claude Code Stop hook entry for `init --agent claude` (`.claude/settings.local.json`) | 8 |
| `codex/` | Codex CLI `.codex/hooks.json` template, kept for v0.1.x and not installed (OD-3), and the open items for the live check (O7) | v0.1.x |
| `skill/` | Agent Skill (`SKILL.md` plus references) | 8 |
| `agents-md/` | AGENTS.md snippet | 8 |

v0.1.0 ships the Claude Code, Skill and AGENTS.md integrations only (R15, OD-3). Codex: Skill and
AGENTS.md; hook support planned for v0.1.x. The static files here are checked by
`test/unit/integrations/`; the hook entry behind them (`wouldfail hook claude`) is built in
Phase 8. Remaining work:
`plan/agents/phase-8-prep.md`.

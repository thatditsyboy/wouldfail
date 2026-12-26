# claude-plugin

The wouldfail Claude Code plugin (03 §1.5.1, 03b §3.1, PLAN §2.1 "Agents"). It contains only the
Stop hook and one skill, `/wouldfail:check`, which also explains setup (W-17).

| Path | What |
| --- | --- |
| `.claude-plugin/plugin.json` | Manifest. No `userConfig`: rounds and thresholds come only from the default branch's config (proposed ruling R-AG1) |
| `hooks/hooks.json` | Stop hook, exec form: `node ${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs`, timeout 180 s, no `onFailure` |
| `scripts/hook.mjs` | Launcher: runs `<project>/node_modules/.bin/wouldfail hook claude`; never downloads; always exits 0 |
| `skills/check/` | The `check` skill: setup, when and how to run, how to fix findings. Its body and `references/` match the standalone skill in `../skill/wouldfail/` (checked by a test) |

Not in the plugin: `bin/` (claude.ai and Cowork refuse plugins that have it), `.mcp.json` (MCP is
v0.2), `agents/` (the test-strengthener subagent is v0.1.x), and the marketplace file
(`.claude-plugin/marketplace.json` at the repo root, Phase 8; see `plan/agents/phase-8-prep.md`).

Check it locally with `claude plugin validate integrations/claude-plugin --strict`. Nothing here
is published or submitted anywhere; the directory submission is an owner action at T-7.

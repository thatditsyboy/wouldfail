# claude-settings

The Stop hook entry `wouldfail init --agent claude` merges into `.claude/settings.local.json`
(personal, gitignored by Claude Code), or into `.claude/settings.json` with `--project` and the
SEC-59 warning (03 §1.5.1, TC-INI-006..009).

[`settings.local.json`](settings.local.json) holds exactly that entry: exec form
(`command` plus `args`), the project's own `node_modules/.bin/wouldfail`, `args` exactly
`["hook", "claude"]` (no range, config path or policy flag, R-WD2 and M7), timeout 180 s, and
no `onFailure`.

For one person across many repos, the plugin in `../claude-plugin/` is the recommended route.

# Agent integration sources and validation

The static agent files in `integrations/` were checked against these documents and tools on
**2026-12-11**. The docs pages carry no version number, so the fetch date and the local tool
versions are the reference. Re-check them when Phase 8 starts and again at T-7 (03 §11 V13):
Claude Code and Codex change their hook and plugin schemas often.

## Documents

| Topic | URL | What we took from it |
| --- | --- | --- |
| Claude Code plugin manifest | https://code.claude.com/docs/en/plugins-reference | `plugin.json` lives in `.claude-plugin/`, everything else at the plugin root; `name` is the only required field, kebab-case, `claude-`/`anthropic-`/`cc-plugin-` prefixes reserved; unknown top-level fields are stripped with a warning (`--strict` fails on them); `engines` and `userConfig.options` need recent versions (older ones reject the manifest); `bin/` blocks claude.ai and Cowork; hook `command`/`args` get `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PROJECT_DIR}` substituted, and hook processes get `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_OPTION_<KEY>` |
| Claude Code plugin components | https://code.claude.com/docs/en/plugins/components.md | Skills supersede `commands/` for new work; `skills/<dir>/SKILL.md` in plugin `p` runs as `/p:<dir>`; plugin hooks go in `hooks/hooks.json` under a top-level `"hooks"` key; `scripts/` is a convention; exec form (`args`) needs no quoting |
| Claude Code hooks | https://code.claude.com/docs/en/hooks | Handler fields `type`, `command`, `args` (exec form, no shell), `timeout`, `statusMessage`, `if`, `async`, `asyncRewake`, `shell`, `onFailure`; default command timeout 600 s; Stop input adds `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`; Stop output `decision: "block"` with a required `reason`; `continue: false` overrides exit 2 and ends the turn; 8-consecutive-continuation cap (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`); `systemMessage` and plain stdout capped at 10,000 characters; `.claude/settings.local.json` is gitignored when Claude Code writes it |
| Claude Code skills | https://code.claude.com/docs/en/skills | Frontmatter fields; `description` plus `when_to_use` truncated at 1,536 characters; keep `SKILL.md` under 500 lines and move detail to referenced files; outside Claude Code only `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools` are allowed (others fail packaging) |
| Claude Code marketplace | https://code.claude.com/docs/en/plugins/marketplace-reference.md | `.claude-plugin/marketplace.json` needs `name`, `owner.name`, `plugins[]` with `name` and a `./`-relative `source`; `claude plugin validate` validates it |
| Agent Skills specification | https://agentskills.io/specification | `name` 1-64 chars, `[a-z0-9-]`, no leading, trailing or double hyphen, equal to the directory name; `description` 1-1,024 chars; `compatibility` up to 500 chars; `metadata` string to string; body under 5,000 tokens and 500 lines; references one level deep; validator `skills-ref validate` |
| Codex hooks | https://developers.openai.com/codex/hooks.md (308 to https://learn.chatgpt.com/docs/hooks.md) | `.codex/hooks.json` loads only in a trusted project after `/hooks` review, keyed by hash; optional top-level `description`; handler fields `type`, `command`, `commandWindows`, `timeout`, `statusMessage`, `async`, `additionalContextLimit`; no exec form documented; Stop input adds `turn_id`, `stop_hook_active`, `last_assistant_message`; `{"decision":"block","reason":…}` becomes a continuation prompt; exit 0 with no output is success; plain text on Stop is invalid; default timeout 600 s; model-visible output about 2,500 tokens before a head-and-tail preview; `features.hooks = false` disables hooks |
| Codex source (Phase 0 spike) | `openai/codex` tag `rust-v0.174.0` | Hook processes run outside the Codex sandbox; failed hooks default to "continue"; no cap on repeated Stop blocks |

## Local validation

| Tool | Version | Command | Result |
| --- | --- | --- | --- |
| Claude Code | 2.1.352 | `claude plugin validate integrations/claude-plugin --strict` | `Validation passed` (exit 0). It also prints three notices that do not change the result: no plugin icon (`ICON_MISSING`), no `network.hosts` declared, and README advice to add a `/plugin install` line |
| Claude Code | 2.1.352 | Same command on a scratch copy with an unknown hook type in `hooks.json` and a `SKILL.md` without a description | `Validation failed` (exit 1): both are warnings that `--strict` turns into errors, so the validator does read both files |
| Claude Code | 2.1.352 | `claude plugin validate . --strict` on the root `.claude-plugin/marketplace.json` | `Validation passed` (exit 0) |
| Claude Code | 2.1.352 | `claude plugin marketplace add <local clone>`, then `claude plugin install wouldfail@wouldfail`, in an empty `HOME` | Both exit 0; the installed `scripts/hook.mjs`, run with a Stop payload, allows with a notice in a project without wouldfail and blocks with the report in one that has it |
| skills-ref | 0.1.0, `agentskills/agentskills@83021e2be457a9b6679148719c1f6074f0ad975e` | `skills-ref validate integrations/skill/wouldfail` | `Valid skill` |
| skills-ref | same | `skills-ref validate integrations/claude-plugin/skills/check` | `Valid skill` |
| Codex CLI | not installed | n/a | The live checks are owner item O7 (`integrations/codex/README.md`) |

`skills-ref` was run with
`uvx --from "git+https://github.com/agentskills/agentskills@83021e2be457a9b6679148719c1f6074f0ad975e#subdirectory=skills-ref" skills-ref validate <dir>`.
Claude Code 2.1.352 was installed from the pinned `.github/tools/claude-code` lockfile with
`npm ci --ignore-scripts`, running the platform binary directly. CI's `agent-integrations` job
runs both validators the same way: `claude plugin validate --strict` on the plugin and the
marketplace, and `skills-ref validate` on both skills (TC-DST-008, TC-DST-013).
`test/unit/integrations/` also enforces the same rules offline. An empty `network.hosts` list
only silences that notice: the validator says it does not read hosts for hooks or skills, so
the manifest leaves the field out rather than claim something nothing checks.

## Notes on versions

- The pinned Claude Code is 2.1.352 (npm `stable`). Some documented fields need versions
  newer than older installs (for example `onFailure` needs 2.1.295, `engines` 2.1.323). The
  manifest uses only fields older versions accept, and a test pins that list.
- The Codex hooks page now redirects to `learn.chatgpt.com` and states that schemas on the
  `main` branch may be ahead of the current release; the page is the release reference.

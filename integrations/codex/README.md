# codex

**Planned for v0.1.x, not installed in v0.1.0 (OD-3, PLAN §3.6.30).** Codex: Skill and AGENTS.md;
hook support planned for v0.1.x. `wouldfail init --agent codex` writes the Skill and the
AGENTS.md block only. This directory keeps the Codex CLI Stop hook template (03 §1.5.2) and the
open items for the owner's live check (O7), which gates the v0.1.x release of the hook. When it
ships, `init --agent codex` will merge [`hooks.json`](hooks.json) into `.codex/hooks.json` and
print the reminder to approve it with `/hooks` in Codex.

| Property | Value | Why |
| --- | --- | --- |
| Location | `.codex/hooks.json` | Codex loads project hooks only from trusted project layers, after a hash-based review in `/hooks` (03 §1.7). Codex plugins with hooks are not eligible for the public plugin directory (spike V9), so the plugin route is not used |
| Command | `npx --no wouldfail hook codex` | Lockfile-pinned local binary; `--no` refuses to download (SEC-58). No other argument: a range, `--config`, `--policy-from` or a policy flag is never forwarded (R-WD2, M7) |
| Form | Shell string | Codex documents no exec form (`args`). The string is constant: nothing from stdin is interpolated (SEC-57) |
| Timeout | 180 s | 120 s check budget plus baseline and start-up; Codex's default is 600 s (03 A6, TC-HK-037) |
| Output | nothing on allow, `{"decision":"block","reason":…}` on block; a human notice goes to stderr (OQ-07), never to stdout, including when the package cannot load | Codex treats exit 0 with empty stdout as success and plain text on Stop as invalid |
| `onFailure` | not set | Codex defaults a failed hook to "continue", so a crash or timeout allows the stop |

Not shipped: a Codex plugin (v0.1.x F7, skill only) and the inline `[hooks]` form in
`config.toml` (03 §1.7 leaves `config.toml` untouched).

## Open items for the owner's live Codex check (O7)

These need an authenticated Codex session, which only the owner has. Each one is a pass/fail
observation against the pinned Codex version; record the version, the date and the transcript
under `eval/harness/codex.json` (TC-EVAL-001). Full protocol: `plan/agents/phase-8-prep.md` §4.

| # | Check | Pass means | If it fails |
| --- | --- | --- | --- |
| O7-1 | A trusted project with this file fires the Stop hook on a hollow fixture | The block `reason` arrives as the next user prompt and the agent edits tests | Codex = skill + AGENTS.md only at v0.1.0 (M-12), stated in the README |
| O7-2 | The second Stop carries `stop_hook_active: true` and is allowed | One block per episode, no third Stop | Phase 8 bug; the state file is the only guard (Codex has no block cap) |
| O7-3 | `/hooks` review: the hook is skipped until approved, and re-approval is needed after `init` changes it | Matches the docs | Update the `init` reminder text |
| O7-4 | V2 sandbox: under `read-only`, `workspace-write` and `danger-full-access`, the hook can write `$TMPDIR` and `<git-dir>/wouldfail/` | Full check runs in every mode | TC-HK-041 fallback: allow with the "could not create temp copies under the Codex sandbox" notice |
| O7-5 | `npx --no wouldfail` resolves in the shell Codex spawns (nvm, volta, fnm, asdf PATH setups) | The local binary runs | Document an absolute `node_modules/.bin/wouldfail` command; check it stays a constant string |
| O7-6 | V9: an 8,000-character `reason` reaches the model intact (Codex previews over about 2,500 tokens) | Full text, or a preview whose head holds the rules and first rows | Lower the agent message cap for Codex |
| O7-7 | `systemMessage` shows as a warning in the TUI and in `codex exec --json` | Visible to the human | Human notice for Codex goes to stderr only; update 03 §1.3 |
| O7-8 | A hook that exceeds the 180 s timeout: the stop proceeds and no wouldfail process is left running | 0 orphans (marker scan) | Tighten the internal budget under Codex |
| O7-9 | A project that also has `.codex/config.toml`: is a sibling `hooks.json` still loaded? | Loaded, with or without the warning about mixed formats | `init` writes the `[hooks]` TOML form or prints it when `config.toml` exists (proposed ruling R-AG4) |
| O7-10 | `codex exec --dangerously-bypass-hook-trust` in a disposable VM fires the same hook headless | Recorded sessions can be scripted | Record interactive sessions by hand |
| O7-11 | `features.hooks = false` in `config.toml` | The hook does not run and nothing breaks | Document it in `docs/agents.md` |

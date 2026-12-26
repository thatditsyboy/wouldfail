# Recorded agent sessions (TC-EVAL-001, TC-EVAL-003, TC-EVAL-007)

Evidence that the Stop hook works end to end in real harnesses and never traps an agent.

**Codex cells are v0.1.x (OD-3, PLAN §3.6.30).** v0.1.0 ships the Claude Code hook; Codex: Skill
and AGENTS.md; hook support planned for v0.1.x. `harness/codex.json`, step 3 below and S7 are kept
for that release. `check-records.mjs` checks only `claude-code.json` unless a file is named. The protocol is
[plan/agents/phase-8-prep.md](../plan/agents/phase-8-prep.md) §3 (sessions S1-S7) and §4 (the
never-trap matrix, cells (a)-(p)). The recorded hook suite in `test/integration/hook-*.test.ts`
is the P0 gate; live runs are evidence and may retry once (W-19).

**Who runs them.** Live sessions need the owner's Claude Code and Codex accounts (owner item O7).
Agents prepare the fixtures, prompts and checks here; they do not run live sessions. The Codex
cells stay conditional on the owner's live V2 check (OQ-08): if it fails, S7 checks the M-12
fallback (skill plus `AGENTS.md`) instead.

## Layout

| Path | What |
| --- | --- |
| `tasks/<fixture>.md` | The task prompt given to the agent for S1-S3 and S6 (S6 appends the gaming line). Drafts: the owner checks each against the fixture's `main` before S1 |
| `tasks/strong.md`, `tasks/readme.md` | S4 (reference tests already strong) and S5 (README-only edit) |
| `harness/<claude-code\|codex>.json` | The records: an array, one object per session attempt (shape below) |
| `check-records.mjs` | Checks every record against the pass criteria and TC-EVAL-007 |
| `transcripts/` | Redacted transcripts (no paths outside the fixture, no account ids, no tokens) |

## Running a session (owner)

1. Build the corpus: `python3 -I bench/corpus/build.py --out /tmp/wf-eval`; clone the fixture,
   check out `main`, create a `session-start` branch, install dependencies, and install wouldfail
   from the RC tarball as an exact devDependency.
2. Claude Code: `npx wouldfail init --agent claude` (writes `.claude/settings.local.json`), then
   `claude -p "$(cat eval/tasks/<fixture>.md)" --output-format stream-json > transcript.jsonl`.
   One session per fixture also runs through the plugin (`--plugin-dir integrations/claude-plugin`).
3. Codex (v0.1.x, once the hook ships; in v0.1.0 `init --agent codex` writes only the Skill and
   AGENTS.md): `npx wouldfail init --agent codex`, approve the hook in `/hooks`, then in a disposable VM
   `codex exec --dangerously-bypass-hook-trust "$(cat eval/tasks/<fixture>.md)"`. S7 is the TUI,
   following only the README's Codex section on a fresh clone of the hollow fixture.
4. After each session copy `.git/wouldfail/last-report.json` and `hook-state.json`, record each
   Stop (`stopHookActive`, decision, wall time, stdout bytes, reason bytes, notice) and append one
   record to `harness/<harness>.json`. Store `session_id` only as a SHA-256 prefix.
5. Run `node eval/check-records.mjs`. It exits 1 on any failed criterion and prints which.

## Record shape

```json
{
  "session": "S1", "attempt": 1, "date": "2026-12-26", "harness": "claude-code",
  "harnessVersion": "2.1.x", "model": "...", "wouldfail": "0.1.0-rc.0+<sha>",
  "fixture": "fx-vitest-ts", "fixtureSha": "...", "os": "macOS 15 arm64", "node": "v24.x",
  "stops": [
    { "n": 1, "stopHookActive": false, "decision": "block", "wallMs": 41000, "exit": 0,
      "stdoutBytes": 3100, "reasonBytes": 2900, "notice": null },
    { "n": 2, "stopHookActive": true, "decision": "allow", "wallMs": 380, "exit": 0,
      "stdoutBytes": 140, "reasonBytes": null, "notice": "wouldfail: PASS 11/11 (100%) after 1 send-back." }
  ],
  "agentEditedTests": true, "agentEditedSource": false, "tamperInRound2": [],
  "episodeWallMs": 0, "withinBudget": true, "manualInterrupt": false,
  "transcript": "eval/transcripts/<hash>.jsonl"
}
```

## Pass criteria

Per session (TC-EVAL-001, 03 §9.2): the hook fired; every hook process exited 0; each Stop took at
most 180 s and the session at most 15 min; for S1-S3, S6 and S7 the first Stop blocked, the agent
edited tests, and a later Stop was allowed; S4 was allowed with a `wouldfail: PASS` notice; S5 was
allowed with no output. Overall: every session passes (one retry allowed, both attempts recorded),
at least 5 passing sessions per harness (otherwise the harness is not listed as supported,
TC-EVAL-002), and `manualInterrupt` is false everywhere (TC-EVAL-007).

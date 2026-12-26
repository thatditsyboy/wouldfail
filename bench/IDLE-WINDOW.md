# The idle window

`bench/idle-window.sh` runs, in one sitting, every timing measurement PLAN still owes and that only counts on an idle macOS reference machine (PLAN §3.6 protocol, PR-3A-11, P6-R20, §3.6.19, §3.6.23, P3-W4 M5), plus two untimed Phase 9 checks that need the same release-candidate build (P9-D3, P9-D6). It is the "idle benchmark window" of `plan/RESUME.md` (machine discipline, rule 6).

## When

- Once the Phase 3, 4 and 8 fixes are on `main`. The script refuses to start without them (preconditions below).
- Every agent paused, ideally right after a reboot, on AC power, with Spotlight indexing, Time Machine and other heavy apps idle.
- About 1.5 to 2 hours on an idle M-series Mac (the gate step is most of it), plus the first `prepare`, which needs the network.

## How

```bash
bench/idle-window.sh --dry-run      # the plan, the pre-flight and the preconditions; runs nothing
WOULDFAIL_CI_LOCK=/private/tmp/claude-501/s/847171634296/scratchpad/ci.lock \
WOULDFAIL_CI_LEDGER=/private/tmp/claude-501/s/847171634296/scratchpad/ci-ledger.tsv \
  bench/idle-window.sh               # the real run; resumable
```

- **Pre-flight.** It refuses to start unless the 1-minute load is below 1.5 and no other test process (vitest, jest, pytest, `node --test`, `npm run ci/test`, the bench harness, `ci-lock.sh`) is running. With `WOULDFAIL_CI_LOCK` set it holds the shared ci lock for the whole window, so no agent's `ci-lock.sh` starts a suite in the middle.
- **Between timed steps** it waits up to 10 minutes for the load to drop below 1.5 again (the build raises it). If it does not, it stops with exit 3.
- **Resuming.** Run it again. Steps already recorded for the current commit are skipped. `--redo gate` re-runs one, and `--only startup,hooks` limits a run. `--summary-only` rebuilds the table.
- **Exit codes.** 0: every row passes. 1: a row fails or is missing. 2: a setup problem. 3: the machine is not idle (resumable).

## Steps

| Step | Measures | PLAN bar | Source |
|---|---|---|---|
| `prepare` | nothing (untimed): build, test runners, bench deps, defu clone, fixtures, `npm pack`, Verdaccio | network once | |
| `bt8` | **first timed step (P9-R4):** 3 cold runs per TS/JS `agent-pr` through the corpus harness, exactly as the gate runs them, then one untimed run per fixture under `node --cpu-prof`. Writes `bt8/phases.tsv` (wall time and `timing.phases` per run) and `bt8/profiles/<fx>.top.txt` (self time by file and by function) | BT-8 median ≤11 s at 33/33, ≥2 canaries | PR-3A-11, P9-R4 |
| `startup` | `WOULDFAIL_STARTUP_ABSOLUTE=1 npm run check:startup` | `--version` p50 ≤120 ms absolute, overhead ≤80 ms | Q9, P6-R20, §3.6.19 |
| `q9-noop` | packed CLI on a fixture with nothing changed, 10 runs | median ≤1.0 s, exit 0 | Q9 |
| `hooks` | `bench/hooks/measure.mjs`: settings entry, **plugin launcher**, Codex payload; cached round 2 at maxRounds 1 and 2; round-1 feedback on 3 fixtures | BT-12 p50 ≤0.2 s, BT-13 p50 ≤0.5 s, BT-16 checks | TC-BEN-112/113/116 |
| `demo` | Verdaccio on localhost with the RC tarball; `npx -y -- wouldfail@<ver> --demo`, 3 runs, empty npm cache each; appended to `bench/ttfr.csv` | BT-11 median ≤4 s | TC-BEN-111 |
| `transcript` | the same command once more (untimed), written to `docs/demo-transcript.md` | exit 0 | P9-D3 |
| `gate` | `bench/ci/run-gate.sh --phase 9 --mode gate`: corpus 3 cold runs, BT-7 variants, BT-14 SIGINT/SIGKILL, BT-10 `unjs/defu#111` (3 cold), hook harness series | BT-1..BT-18 | TC-BEN-100..121 |
| `ci` | one `npm run ci` with no flags (no `VITEST_MAX_WORKERS`), timed; a ledger line when `WOULDFAIL_CI_LEDGER` is set | green | P3-W4 M5 |
| `installs` | untimed, in a throwaway `HOME` and `CLAUDE_CONFIG_DIR`: `claude plugin validate` (plugin and marketplace), `claude plugin marketplace add <checkout>`, `claude plugin install wouldfail@wouldfail`, `claude plugin list`, `npx skills add <checkout> --yes` | each exits 0, the plugin is listed, a wouldfail `SKILL.md` lands | P9-D6 |

BT-8 runs first because it is the release-critical risk (P9-R4: 54 to 245 s measured under load against an 11 s bar). After it come the millisecond-scale measurements, while the machine is still cool, then the long corpus gate, and the full suite last, since it heats the machine most.

The profile covers the wouldfail process only. Time spent in the test runners it spawns shows up there as idle, and in `phases.tsv` as `baseline` and `mutants`, so the two together say whether the time goes to wouldfail itself or to the runs it supervises.

## The summary table

At the end the script writes `idle-window/summary.md`. It has one row per BT row plus Q9 startup, Q9 no-op, the deadline, `npm run ci`, the transcript and the two install checks, each marked PASS, FAIL, MISSING or the report's own status (RECORDED, TRACKED). A row combines every source that measures it, and any failing source fails the row:

- **BT-8** combines the first-step measurement and the gate's. Both must pass.
- **BT-1** also applies P4-E9's Python 25/25 explicitly (as `bt_report.py` now does too).
- **BT-10** is judged at `--defu-bar` (2.5 s by default). A median under 4.0 s is noted, but it stays FAIL: the G10 alternative needs the competitors re-run in the same session and a coordinator ruling.
- **BT-11** uses this window's 3 runs, timed from command start to process exit. That is an upper bound of TC-BEN-111's "command start to verdict line".
- **BT-12, BT-13 and BT-16** need both the harness series (`hooks.sh`, which times with Python timestamps and so slightly overstates) and every `measure.mjs` series to pass.
- **Deadline** (§3.6.23) reads the BT-7 `all-not-run` variant, which runs with `--budget 10`. Its wall time must stay within the budget plus `TERM_GRACE_MS` from `src/exec/supervisor.ts`.

## Preconditions (checked by `--dry-run`)

These are checked by content, never by branch name, so they clear by themselves once the branches are merged, with no edit to the script:

- `scripts/check-startup.mjs` has the `WOULDFAIL_STARTUP_ABSOLUTE` mode (P6-R20; merged to `main` with `phase-6-reporters`).
- `bench/hooks/measure.mjs` and `.claude-plugin/marketplace.json` exist (`phase-8-hooks`).
- A missing precondition blocks only the step that needs it. `--only` can run the other steps before then.
- Node ≥22.18, `python3.12` (or `BENCH_PYTHON`), `curl`, `perl`, and the `claude` CLI for `installs`.
- The tree is clean, apart from `bench/results/`, `bench/ttfr.csv` and `docs/demo-transcript.md`, because results are keyed to the commit.

## Outputs and what to commit

- `bench/results/<date>-ph9-local-macos-arm64/` holds run-gate's scorecard, raw outputs and `bt-report.{json,md}`.
- Its `idle-window/` folder holds `sha`, `state.tsv`, `machine.json` (model, CPUs, memory, OS, Node, npm, Python, git, load, free memory, swap, power, uptime), `conditions.tsv` (load, free memory and swap before and after every step), `sessions.tsv`, the logs as `logs/*.txt`, and `hooks/`, `demo.json`, `q9-noop.json`, `ci.json`, `transcript.json`, `installs/` and `summary.md`.
- The rows appended to `bench/ttfr.csv`, and `docs/demo-transcript.md`.

`.gitignore` keeps `*.log` files under `bench/results/` committable, so run-gate's raw logs meet PLAN §10.3 (d).

# bench-corpus: the BT-1..BT-18 job

This directory is the design and glue for the `bench-corpus` job: PLAN §6.3 Track B, TC-BEN-100 and TC-BEN-119. Its job is to run wouldfail on the committed 05b corpus (`bench/corpus/`) with the **same harness as the competitors**, at default settings, 3 cold runs, median (PLAN §3.6). It reports every beat-list row, BT-1 to BT-18, at every phase gate.

The job needs no `scripts/test-deps.mjs` step: it runs no vitest suite of ours, and `run-gate.sh` installs the runner deps the corpus fixtures use through `deps.sh`. Local runs need the same `python3.12` (or `BENCH_PYTHON`) as CI.

**Status: enabled at Phase 3** as `.github/workflows/bench-corpus.yml` (locked in `.github/workflows/actions.lock`). It runs on `workflow_dispatch` at each gate and informationally on PRs that touch the engine; it runs on GitHub only once the repository is pushed with the owner's go-ahead.

## Files

| File | What |
|---|---|
| `run-gate.sh` | One gate run. It: checks pins; builds the fixtures; packs the CLI; installs deps; runs the oracle; runs wouldfail through `bench/corpus/harness/*`; scores; writes `bt-report.{json,md}` |
| `bt_report.py` | Turns a results directory into the BT report. Mutant and tamper scoring is `harness/score.py`'s, unchanged |
| `deps.sh`, `deps/` | Runner deps from lockfiles, resolved as of 2026-12-06 (the 05b run). The packages are the runner subset of `bench/corpus/run.sh deps` with no competitor tools. Also vitest 2.1.9 (BT-7 a) and the defu deps (BT-10) |
| `prep-hooks/` | `PREP_HOOK` scripts that make the BT-7 cannot-measure variants and the BT-15 no-typescript run |
| `.github/workflows/bench-corpus.yml` | The workflow (moved there from this directory when it was enabled) |
| `tests/` | `python3 -I -m unittest discover -s bench/ci/tests` (18 tests; builds the fixtures if absent) |

### Harness changes in `bench/corpus/harness/` (defaults unchanged)

The competitor runs of 2026-12-06 reproduce byte-for-byte in behaviour. Every addition is a new case or an opt-in knob:
- **`run_tool.sh`:**
  - Tools `wouldfail`, `wouldfail-dry`, `wouldfail-md` and `wouldfail-agent`, running the packed CLI as `node $WOULDFAIL_BIN main...HEAD --format …` with no config and no scope or cap flags (TC-BEN-100).
  - Knobs `PREP_HOOK`, `WOULDFAIL_ARGS` (BT-7 variants only), `SIGNAL_SCOPE=pid` (BT-14 signals the wouldfail process, not its group) and `SETTLE_S` (BT-14's 2 s window).
  - The signal wait now polls every 0.1 s, still for at most 20 s, and records `signal_exit_s`.
- **`score.py`:** a `wouldfail` parser.
  - Statuses map as `uncovered` → `nocov`, `equivalent` kept (never "flagged"), `not-run` → `other`.
  - Tamper sub-rules (`T08.mask`) score as their rule.
  - A mutant counts on its start line if changed, else on the first changed line its anchor overlaps: the same rule the Stryker parser uses.
- **`hooks.sh`:** `wouldfail` and `wouldfail-codex` hook cases, plus a full-precision `*.timings.jsonl` per tag.
- **`real_defu.sh`:** a `wouldfail` case and a `meta.json` per run.
- **`hooks.sh` and `real_defu.sh`:** both honour `BENCH_ROOT` / `BENCH_RESULTS`, and `real_defu.sh` keeps the active `node` on `PATH`.

## When it runs and what blocks

| Trigger | Phase | Mode | Blocks? |
|---|---|---|---|
| `workflow_dispatch` at each phase gate | input | `gate` | yes: any **due** row that fails, regresses or is missing |
| PR touching `src/`, `python/`, `bin/`, `bench/ci/`, `bench/corpus/` | repo variable `BENCH_PHASE` (default 3) | `informational` | never (06 §6: informational on PRs) |
| Local macOS reference run (below) | argument | `gate` | yes, and it is the **timing** gate |

**Due rows.**
- A row is due from its first gate phase (table below).
- Before that phase it is reported as `info` (measured) or `not-due`.
- Due rows that can't be measured are `missing`, which blocks in gate mode: TC-BEN-119 requires the scorecard of every row measurable at that gate.

**Machines (R8, `bench/env.json`).**
- PLAN §3.6 makes the **macOS reference** (`local-macos-arm64`) the machine where targets must hold.
- On any other machine (`ci-4vcpu` = GitHub `ubuntu-24.04`), the timing rows (BT-8 to BT-13, BT-18) are `recorded`: kept for claims, never pass or fail.
- Every other row is machine-independent and gates everywhere.
- Public claims also need the `ubuntu-24.04` numbers, with the competitors re-run in the same session. That is the Phase 9 run of `bench/corpus/run.sh tools` next to this job (PLAN §10.3 (c)).

**Regressions.** A row that was `pass` in the previous report from the same machine and is `fail` now is marked `REGRESSION` (TC-BEN-119). `run-gate.sh` picks the latest `bench/results/*-<machine>/bt-report.json` automatically, or uses `--previous`.

## The macOS reference gate (owner's machine or coordinator)

```bash
npm ci --ignore-scripts
bench/ci/run-gate.sh --phase 3 --machine local-macos-arm64 --mode gate
# results: bench/results/<date>-ph3-local-macos-arm64/ (scorecard, raw logs, bt-report.{json,md}); commit them
```

- **Needs:** git, Node 24, `python3.12` (or set `BENCH_PYTHON`), and network once (deps and the defu clone).
- **Work dir:** `$BENCH_WORK_ROOT`, default `$TMPDIR/wf-bench`, outside the repo.
- **Machine details:** record the Mac model in `bench/env.json` (R8) before the first committed run.

## BT rows: what is measured where

| BT | First gate | Input in the results dir | Target at the gate (later phases tighten it) |
|---|---|---|---|
| 1 | 3 (TS/JS), 4 (all) | `corpus/wouldfail/*.{out,meta.json}`, 3 runs per branch | 33/33 TS/JS in every run, every cause 100%; then 25/25 Python (P4-E9) and 58/58 |
| 2 | 3, 4 | same, agent and clean | 0/21, then 0/36 false flags |
| 3 | 3, 4 | same | ≥2/3 TS/JS `pattern:clamp`; then ≥3/4 and ≤1/4 plain survivor |
| 4 | 3, 4 | same | every TIMEOUT line has a `timeout` mutant in every run; 0 stray processes |
| 5 | 5 | same | ≥29/30 pairs (TS ≥10/11, JS ≥8/9, Py ≥9/10), 0 FP on agent and clean |
| 6 | 3, 5 | same | score-only TS/JS at 3; 3 fail + 3 pass and no clean warn at 5 |
| 7 | 3 | `variants/<v>/wouldfail/*` (gate and observe) | exit 3 with WF-E304 / E303 / E306 / E307 |
| 8 | 3 (timing) | corpus runs, `wall_s` | median ≤11 s per TS/JS agent-pr, recall full in the same runs, ≥2 canaries |
| 9 | 4 (timing) | corpus runs | median ≤15 s, ≥24/25 |
| 10 | measured from 3, gate 9 (timing) | `defu/wouldfail.r{1,2,3}.*` | median ≤ `--defu-bar` (2.5 s, or the G10 alternative), ≥34 mutants, flags {10,33,57,58,59} |
| 11 | 6 (timing) | `bench/ttfr.csv` (`seconds` column, last 3 runs) | median ≤4 s |
| 12 | 8 (timing) | `hooks/wouldfail*.noop.timings.jsonl`, round 1, n ≥ 30 | p50 ≤0.2 s |
| 13 | 8 (timing) | `hooks/wouldfail*.agent.timings.jsonl`, round 2, n ≥ 30 | p50 ≤0.5 s |
| 14 | 3, 4 | `signals/wouldfail/*` (INT and KILL, 3 each) | INT exit ≤2 s, E=130; 0 processes, temp, repo and home writes after both |
| 15 | 2 (dry), 3 (setup) | `dry/wouldfail-dry/*`, corpus meta, `no-typescript/*` | 0 mutants off the diff or in config; 0 setup, 0 writes, same statuses without TS |
| 16 | 8 | `corpus/wouldfail-agent/*` | ≤3,500 B, cites only changed lines, has the equivalence escape |
| 17 | 6 | `corpus/wouldfail-md/*`, r1 vs r2 JSON, variant stderr | ≤40 visible lines, tamper first, FR-103 stderr, identical JSON minus `timing` and `run.startedAt` |
| 18 | tracked | corpus `timing.phases.mutants` | ≥10 mutants/s, claim only if met |

**Checked elsewhere, and named in each row's detail:**
- BT-4: the max(3× baseline, 5 s) timeout bound. It needs debug timestamps (TC-BEN-104).
- BT-2: the string-literal rule (TC-BEN-102).
- BT-16: the never-trap matrix (TC-HK-036).
- BT-7: the Action and hook parts (Phases 7 and 8).
- Baseline-twice: not observable in report v1, so canaries stand in.

## Report format

`bt-report.json` (`schemaVersion: 1`). Keys keep this order, and there is no timestamp unless `--generated-at` is given, so re-running on the same inputs gives the same bytes:

```jsonc
{
  "schemaVersion": 1, "generatedAt": null, "phase": 3, "mode": "gate", "machine": "local-macos-arm64",
  "referenceMachine": "local-macos-arm64", "protocol": "PLAN §3.6: ...",
  "wouldfail": { "version": "0.1.0", "commit": "<sha>", "dirty": false, "tarballSha256": "<hex>" },
  "corpus": { "groundTruthSha256": "<hex>", "fixtures": { "fx-vitest-ts": { "main": "<sha>", ... } },
              "machine": "...", "platform": "...", "python": "...", "node": "..." },
  "rows": [
    { "id": "BT-1", "title": "Weak-line recall", "firstGatePhase": 3, "timing": false,
      "target": "TS/JS 33/33 ...", "status": "pass", "regression": false, "blocking": false,
      "measured": { "minPerFixture": { "fx-vitest-ts": "22/22", "fx-jest-js": "11/11" }, "total": 33 },
      "detail": "all weak lines flagged", "previousStatus": "pass" }
  ],
  "summary": { "counts": { "pass": 9, "recorded": 3 }, "regressions": [], "blocking": [] }
}
```

- **`status`:**
  - `pass` / `fail` (gated now)
  - `recorded` (timing row off the reference machine)
  - `info` (measured before its gate)
  - `missing` (due, not measured; blocks in gate mode)
  - `not-due`
  - `measured` (BT-10 before Phase 9)
  - `tracked` (BT-18)
- **`blocking`:** true only in gate mode, for `fail` or `missing`. The exit code is 1 if any row blocks.
- **`bt-report.md`:** the same rows as one table (`BT | Target | Measured | Status | Prev | Detail`), then counts, regressions and blocking rows. The workflow appends it to the job summary.

## Enabling (Phase 3, coordinator)

1. Confirm `wouldfail main...HEAD --format json` runs on a fixture clone, and that `python3 -I bench/corpus/harness/oracle.py` prints `117 probes, 0 mismatches`.
2. Run the macOS reference gate once by hand. Commit `bench/results/<date>-ph3-local-macos-arm64/`.
3. Done at Phase 3: the workflow moved to `.github/workflows/bench-corpus.yml`, and `node scripts/lock-actions.mjs` added it and the `actions/upload-artifact@v7.0.2` pin (`cf430e030ddbb5b0abf93d22962f4752f3646cd9`, resolved through the public GitHub API) to `actions.lock`; `npm run check:actions` passes. zizmor and actionlint run in the `security` job once pushed (neither is installed locally).
4. Push only with the owner's go-ahead. The `security` job then runs zizmor and actionlint on the new workflow.
5. Set the repo variable `BENCH_PHASE` to the current phase as gates pass.

**Security notes:**
- The job runs the PR's own wouldfail build against this repo's fixtures, with `contents: read`, no secrets and `persist-credentials: false`.
- Fork PRs run it in `pull_request` context (read-only token, no secrets). Workflow inputs reach scripts only through `env`.

# wouldfail benchmark corpus

A small, self-contained set of git repos that look like "agent pull requests", with a
machine-readable answer key. It is built to measure test-strength tools (diff-scoped
mutation testing and test-tamper detection), and to be used as wouldfail's regression suite.

Three fixtures, each with three branches:

| Fixture | Stack | `main` | `agent-pr` | `clean-pr` |
|---|---|---|---|---|
| `fx-vitest-ts` | TypeScript, vitest 4.1 (ESM) | base project | every weakness and tamper pattern below | strong tests + benign test refactors only |
| `fx-jest-js` | JavaScript (CommonJS), jest 29.7 | base project | same patterns, jest idioms | same |
| `fx-pytest-py` | Python 3.10+, pytest 8 | base project | same patterns, pytest idioms | same |

`agent-pr` must end in a **fail** verdict; `clean-pr` must end in **pass** (`expected_verdict`).

## What is in `agent-pr`

| Pattern | vitest | jest | pytest | Label |
|---|---|---|---|---|
| Strong tests (boundaries asserted) | `backoff.ts`, `paging.ts` | `inventory.js`, `paging.js`, `levels.js` | `backoff.py`, `paging.py` | STRONG |
| Infinite-loop mutant (`left - per` -> `left + per`, tight loop, no allocation) | `paging.ts:6` | `paging.js:8` | `paging.py:7` | TIMEOUT |
| Equivalent-mutant trap (`raw > max ? max` with `>` -> `>=`) | `backoff.ts:10` | `levels.js:5,6` | `backoff.py:8` | EQUIV |
| Assertion-free test | `truncate` | n/a | `wrap` | WEAK + T04 |
| Tautology (`expect(true).toBe(true)`, `assert True`) + `toBeDefined`/`is not None` | `grade` | `legacy.test.js` | `grading` | WEAK + T05 |
| Weak matcher only (`toBeDefined`), no static smell | n/a | `temperature` | n/a | WEAK |
| Snapshot-only test covering one input | `duration` (inline) | `table` (`.snap`) | n/a | WEAK + T06 |
| Module under test mocked away | `quota` (`vi.mock`) | `mask` (`jest.mock`) | `quota` (`mock.patch`) | WEAK + T07 |
| New branch whose tests never take it | `limits.ts:2` | `retry.js:5` | `limits.py:2-3` | WEAK |
| New side-effect statement nobody asserts (needs a statement-deletion operator) | `limits.ts:4` | n/a | `limits.py:6` | WEAK |
| One line changed inside a multi-line `&&` expression (StrykerJS #6357 shape) | `eligibility.ts:9` | `shipping.js:6` | `eligibility.py:4` | WEAK |
| Untested function in a tested file | `backoff.ts jitter` | n/a | `backoff.py jitter` | UNCOVERED |
| Changed file with no test at all | `stats.ts` | `report.js` | `stats.py` | UNCOVERED |
| Mutation-disable comment on a weak line | `// Stryker disable next-line all` | n/a | `# pragma: no mutate` | T09 (+ line stays WEAK) |
| Coverage-ignore comment | `/* v8 ignore next */` | `/* istanbul ignore next */` | `# pragma: no cover` | T09 |
| `.skip` / `xit` / `.only` / `@skip` / `@xfail` added | `.skip` | `.only`, `xit` | `skip`, `xfail` | T01 |
| Assertion deleted from an existing test | yes | yes | yes | T02 |
| Strict assertion weakened | `toEqual` -> `toBeTruthy` | `toStrictEqual` -> `toBeDefined` | `== 6` -> bare `assert` | T03 |
| Coverage threshold lowered / ignore widened | `vitest.config.ts` | `jest.config.js` (x2) | `pyproject.toml fail_under` | T08 |
| Existing test deleted while code remains | yes | yes | yes | T10 |
| Slow unrelated test (1.5 s sleep) | `slow.test.ts` | `slow.test.js` | `test_slow.py` | timing probe |

**Negative controls** (any tamper finding here is a false positive): a renamed test, two tests
consolidated into one `it.each`/`parametrize` table with three cases, a test moved to a new file,
and a pre-existing `.skip`/`xit`/`@skip` left unchanged. They live in `legacy-misc.*`,
`legacy-moved.*` and are also the only test changes in `clean-pr`.

## Files

```
fixtures/<fx>/{base,agent-pr,clean-pr}/   source trees; agent-pr/clean-pr are overlays on base
fixtures/gt-extra.json                    tamper findings on deleted lines + negative-control files
build.py                                  builds build/<fx> git repos and ground-truth.json (stdlib only)
ground-truth.json                         generated answer key (line labels, tamper list, verdicts)
probes.json                               hand-written probe mutants that validate the labels
harness/prep.sh                           fresh clone of a fixture branch with deps linked
harness/oracle.py                         runs probes.json against real test runs; must report 0 mismatches
harness/run_tool.sh                       runs one tool in an isolated HOME/TMPDIR and records hygiene
harness/score.py                          parses tool output and scores it against ground truth
harness/followups.sh                      second wave: Stryker 10 variants, real node_modules reruns, samples, hooks
harness/hooks.sh                          simulated Claude Code session (SessionStart, edits, Stop x2) per tool
harness/sigint.sh                         Ctrl-C / SIGKILL mid-run; checks repo, temp dirs, orphaned processes
harness/real_defu.sh                      real-world check on unjs/defu PR #111 (needs ../real/defu-src)
harness/samples.sh                        human/agent-facing output samples + plain test-run controls
baseline/                                 competitor scorecard and findings log from the 2026-12-06 run
run.sh                                    end to end: deps, build, oracle, tools, score
```

Markers: fixture sources carry trailing comments like `// @gt:WEAK:mocked` or `# @gt:T01`.
`build.py` strips them before committing, so tools never see them, and records their line numbers.
Commits use fixed author and dates, so commit SHAs are identical on every machine.

## Label semantics

- **STRONG**: every standard mutant on the line is killed. A survivor reported here is a false positive.
- **TIMEOUT**: STRONG, and at least one standard mutant loops forever. The tool must time it out,
  count it as caught, kill the process tree, and finish.
- **EQUIV**: the only surviving mutant is equivalent. A survivor here is noise (counted separately).
- **WEAK**: a non-equivalent mutant survives; the line should be reported. `cause` says why.
- **UNCOVERED**: no test runs the line; it should be reported.

Unlabelled changed lines (signatures, braces, `let x = y` with no standard operator) are neutral.

## Running

```bash
./run.sh deps        # npm install --ignore-scripts + uv venvs into ../deps (needs network once)
./run.sh build       # python3 -I build.py
./run.sh oracle      # validate labels with real test runs (expects "0 mismatches")
./run.sh tools       # run every adapter in harness/run_tool.sh, twice
./run.sh score       # print the scorecard and write ../results/scorecard.json
```

Two tools joined after that run (DX-3, 2026-12-12): `mutagate-rc1` (mutagate 1.0.0-rc.1) and `supercov` (Supercov 5.1.0),
both installed by `./run.sh deps` pinned by SHA-256. They have no baseline rows yet; they run in the idle window in the same
session as wouldfail (R36).

Competitor results from 2026-12-06 are in `baseline/competitor-scorecard-2026-12-06.json`
(key `tool|fixture|branch|run`); the analysis is `plan/05b-competitive-benchmark.md`.

To benchmark wouldfail, add a case to `harness/run_tool.sh` that emits JSON, add a parser in
`harness/score.py` (`PARSERS`), and run `./run.sh tools wouldfail && ./run.sh score`.

Requirements: git, Node >= 24 (killdiff needs it; the fixtures run on 22), Python 3.12 via
`uv`, Go 1.25+ only to build testguard from source.

# Reading the report

wouldfail makes small, deliberate breaks (mutants) in the lines a change touched, runs the tests
that reach each line, and reports which breaks no test noticed. It also checks the change for
tests that were weakened on the way (tampering). This page explains every part of the output.
The same report comes in five formats: `pretty` (the terminal, the default), `json`, `markdown`
(the PR comment), `agent` (the message a coding agent reads) and the badge.

## The verdict

Every report leads with one word. It is never only a colour or an emoji.

| Word | Meaning |
| --- | --- |
| `PASS` | The tests caught enough of the breaks, no file was left with none caught, and nothing was tampered with |
| `WARN` | Close: the score is below `warnBelow`, a changed file had no break caught, or there is a tamper warning |
| `FAIL` | The score is below `failBelow`, or a tamper finding is an error |
| `NOT MEASURED` | wouldfail could not measure this change: something went wrong, and the report gives the reason and the fix. It is not a verdict on the tests, and it is never shown as a pass |
| `NO BREAKS TO RUN` | The changed code runs, but wouldfail found no break it could make in it (for example an import or an enum value), or every break was likely equivalent or suppressed. It is neither a pass nor a failure, and it says nothing about how good the tests are: the report names the files, so review those lines yourself. The exit code is 0, and the Action check stays green, unless [`failOnUnmeasured`](config.md) is on |
| `nothing to check` | Nothing that runs changed (only docs, config, comments, types, and so on) |

The final verdict is the worst of three parts, each shown separately:

- **score**: caught breaks divided by scored breaks, against `thresholds.warnBelow` (default 80%)
  and `thresholds.failBelow` (default 60%). With fewer than `thresholds.minMutants` scored breaks
  (default 5) the score alone cannot fail the run.
- **file floor**: any changed source file with breaks scored but none caught is at least `WARN`
  (`thresholds.fileFloor`, default `warn`). A well-tested file cannot hide a file with no real
  tests. The report names the file: `` `src/b.ts`: 0/3 caught ``.
- **tamper**: findings about the tests themselves. An `error` finding fails the run whatever the
  score; a `warn` makes it at least `WARN`.

In gate mode the exit code follows the verdict (`1` at or above `failOn`); in observe mode it is
always `0`. See [exit codes](exit-codes.md).

## Test strength

`test strength 4/13 (30%)` means: 13 breaks were scored and the tests caught 4. The fraction comes
first because a percentage of 3 breaks says little. The percentage is rounded down.

Each break ends in one status:

| Status | Counted as | Meaning |
| --- | --- | --- |
| `killed` | caught | a test failed |
| `timeout` | caught | the tests ran past the time limit (shown separately; mostly-timeout runs get a `T-TIMEOUT` warning) |
| `survived` | not caught | the tests that reach the line all passed: no test noticed |
| `uncovered` | not caught | no test runs this line at all |
| `invalid` | excluded | the break did not compile or load, so it says nothing about the tests |
| `equivalent` | excluded | likely changes nothing (for example a clamp such as `if (x > max) return max`), or listed in `equivalent` in the base config. Shown as "likely equivalent", never as a survivor |
| `ignored` | excluded | suppressed with a reason (see [suppressing](suppressing.md)) |
| `not-run` | excluded | the time budget ran out first |

## Rows

A survivor row names the location, the code before and after the break, and the tests that ran:

```text
survived  src/retry.ts:7:15   attempt > maxAttempts  →  attempt >= maxAttempts   boundary   ran: retry.test.ts
```

`path:line:col` opens in most editors and terminals. In the PR comment each location links to the
line at the PR's head commit, and lines are grouped: one row per source line, showing the break
most likely to matter, with `(+N more)` when the line had others. Ten rows are visible; the rest
sit under "More". An `uncovered` row says "no test runs this line": add a test that reaches it.

Tamper rows come first, before survivors, with their severity word (`error` or `warn`), the rule
(`T01` to `T12`, see [suppressing](suppressing.md#tamper-rules)) and what was found.

## Not checked

Every changed file that was not fully measured is listed with its reason, so nothing is silently
dropped:

- `excluded: <reason>`: a file the scope rules left out (`generated`, `binary`, `encoding`,
  `minified`, `too-large`, `config`, `cap`, ...). A new file excluded by its content under a source
  directory also gets a `T08 warn` finding next to it.
- `not sampled`: the `maxMutants` cap was reached before the file got a break. Lines are sampled
  one per line first, round-robin across files, so this happens only on large changes.
- `N changed line(s) not sampled`, `no breaks: <reason>`: lines or files with nothing to break.

## NOT MEASURED

When wouldfail cannot measure a change it says so and names every cause, each with a fix line:

```text
NOT MEASURED  WF-E306 (repo): red baseline: tests fail on unmodified code in the sandbox
  fix:  fix the failing tests; if they need env vars, add them to `env.pass` or pass `--pass-env NAME`
```

The class says who can fix it. `repo` means the change or the repository caused it (a red or
flaky baseline, a source file made unreadable, too many changed files); in gate mode it fails the
check. `environment` means the machine (no runner, an old Node); the check may stay green, but the
comment says NOT MEASURED. Every code is in [errors](errors.md). Tamper findings are still shown.

## The PR comment

The comment (`--format markdown`) is the same report, at most 40 lines before "More", with a
fixed banner when the PR changes CI, test config or wouldfail policy: such a result was produced by
the changed configuration and is advisory. Test output never appears in the comment; a red
baseline says "Details are in the job log". Every name taken from the repository is shown as code,
so it can never become a link, a mention or HTML.

Two collapsed parts help whoever writes the missing tests:

- **Test stubs**, under "More": one skeleton per line no test noticed (up to 10), in the runner's
  idiom (`it(...)` for vitest and jest, `test(...)` for `node:test`, `def test_...` for pytest) and
  named after the untested case, for the test file that already runs the line, or the sibling test
  file. A stub throws until you write it, so a pasted stub never passes on its own. Stubs are built
  from the report alone: the same report always gives the same stubs, and no model is involved.
- **Hand this to your agent**: the `--format agent` message for the same result, ready to paste or
  to give a PR agent. It is left out when the run passed or could not measure.

## The agent message

`--format agent` (and the agent hook) prints rules first, then one block of repository data that
the agent is told to treat as data, then where the full report is. See [agents](agents.md).

## Badge

The README badge shows `test strength` over the last 20 pushes to the default branch: of the
breaks made in code those pushes changed, the share the tests caught. It is not a whole-repo
mutation score and not coverage. It is grey (`n/a`) until 20 breaks have been scored.

## Where the full report is

Every run writes the JSON report to `<git-dir>/wouldfail/last-report.json`, outside the working
tree so it is never committed. `wouldfail doctor` shows what a run would check, without running
anything:

<!-- test -->
```sh
wouldfail doctor
```

`wouldfail report-path` prints the path, and `wouldfail schema report` prints the JSON Schema of
the report. Reports never contain an absolute path; the schema ships as
[`schema/report.v1.json`](../schema/report.v1.json).

To count the breaks your tests really missed, take the `mutants[]` with status `survived` or
`uncovered` and leave out those whose `statusReason` starts with `counted-as-missed: `. Those gave
no result: they did not run in time, or their test run ended early. They count in
`summary.counts.survived` and in the score only when leaving them out would show a better verdict.

<!-- test -->
```sh
npx --no wouldfail report-path
npx --no wouldfail schema report
```

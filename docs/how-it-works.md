# How it works

A tour of one run, then how wouldfail decides the verdict and why a result can be trusted. The
design document is `plan/02-architecture.md`.

## One run

1. **Range.** With no argument, the change is everything since the merge base with the default
   branch, including uncommitted and untracked files. `wouldfail main...HEAD` checks commits only.
2. **Scope.** Changed files are classified as source, test or config. Generated, vendored, binary,
   minified and oversized files are excluded and listed with a reason. These rules are read from
   the base branch, so a change cannot move its own code out of scope: if it tries, the file stays
   in scope and a `T08` finding names it.
3. **Breaks.** On each changed source line wouldfail makes small changes from nine classes (see
   [operators](operators.md)): `>` to `>=`, `===` to `!==`, `&&` to `||`, a returned value
   replaced, a statement removed, a constant nudged by one, and so on. Logging calls, string
   contents and type-only code are skipped. Lines are sampled one per line first, round-robin
   across files, so a large change still gets a break on every line before any line gets a second.
   Breaks that produce the same code as another break, or (Python) the same bytecode as the
   original, are set aside as equivalent.
4. **Sandboxes.** Each worker gets a copy of the repository outside your tree. wouldfail never
   writes to your files or your `node_modules`, and in `.git` only to `.git/wouldfail/` (the last
   report). Before every run the copy is reset: whatever a test created or changed in it, in its
   temp directory, its isolated home and the test runner's cache is gone (so a test cannot rewrite
   jest's cached modules to make a later run look caught), and every changed source file is
   rewritten. Your installed
   dependencies are not copied: the tests run with the same access to `node_modules` and the
   Python environment as in a normal test run, so a test that writes there changes your install.
   wouldfail checks those trees before and after the run and reports any change (`WF-E328`).
5. **Baseline.** The tests that reach the changed lines run twice on the unmodified code: once
   instrumented, which also records which test reaches which line, and once plain. If they fail or
   the two runs disagree, the run stops: NOT MEASURED, never a pass.
6. **Run.** Each break is applied in a sandbox and the tests that reach its line run. A failing
   test catches it; if every test passes, no test noticed. Canary runs are mixed into the same
   queue (see below).
7. **Tamper check.** The diff of the tests and config is checked for weakened tests (`T01` to
   `T12`, see [suppressing](suppressing.md#tamper-rules)). In the GitHub Action, once it is published, this
   also runs in a `precheck` step before any install step.
8. **Verdict.** Score, per-file floor and tamper findings combine into one verdict, printed in the
   format you asked for (see [reading the report](reading-the-report.md)).

No network, no telemetry, no LLM, no account. The same commit, seed, settings and wouldfail version plan the same
breaks; see [determinism](#determinism-and-cleanup) for what can still change a result.

## How it decides

### The score

Each break ends in one status. `killed` and `timeout` count as caught; `survived` and `uncovered`
(no test reaches the line) count as not caught; `invalid`, `equivalent`, `ignored` and `not-run`
are excluded from the score but always listed. Test strength is caught divided by scored, shown as
a fraction first and then as a percentage rounded down. The thresholds compare the exact fraction.

| Score | Score verdict |
| --- | --- |
| at or above `thresholds.warnBelow` (default 80) | pass |
| below `warnBelow`, at or above `thresholds.failBelow` (default 60) | warn |
| below `failBelow` | fail |
| fewer than `thresholds.minMutants` scored (default 5) | no score verdict |

### The per-file floor

A good score on one file must not hide a file with no real tests. Any changed source file with
breaks scored and none caught gets the file verdict `thresholds.fileFloor` (default `warn`), and
the report names it: `` `src/b.ts`: 0/3 caught ``. A changed source file that no test reaches at
all is flagged the same way.

### Tamper findings

Each finding has a severity. A `warn` makes the verdict at least `WARN`; an `error` makes it
`FAIL` whatever the score, even with every break caught. Severities come from `tamper.Txx` in the
base branch's config. The rules, in short:

| Rules | What they look for |
| --- | --- |
| `T01`, `T10` | tests skipped, focused, turned into todos, or deleted while their code stayed |
| `T02`, `T03`, `T04`, `T05` | assertions removed, weakened, missing from a new test, or tautological |
| `T06`, `T07` | snapshot-only tests, snapshots rewritten next to their source, the module under test mocked |
| `T08` and its sub-rules | gates loosened: thresholds, ignore patterns, masked test commands, install-time scripts, loosening Action inputs, scope tricks, a change that makes itself unmeasurable |
| `T09` | suppression comments added; the line behind them is broken anyway |
| `T11`, `T12` | tests that read source text or code objects, and code that detects the check |

The full table, with every sub-rule and its default, is in
[suppressing](suppressing.md#tamper-rules).

### The final verdict

The verdict is the worst of the score verdict, the file floor and the tamper verdict. In gate mode
the exit code is 1 when the verdict is at or above `failOn`; in observe mode it is 0. If nothing
that runs changed (only docs, config or types), the verdict is `nothing to check`. If changed code
runs but gives no break to make, or every break was likely equivalent or suppressed, the verdict is
`NO BREAKS TO RUN`: neither a pass nor a failure, and no evidence either way about the tests. It
exits 0 unless `failOnUnmeasured` is on. Tamper findings still apply to both.

## Why a result can be trusted

A mutation result is only as good as the harness. These checks run on every run, in the CLI, the
Action and the hook, and none can be turned off from a pull request.

- **Baseline twice.** The instrumented and plain baseline runs must agree. A test that fails only
  under instrumentation is reported as such. Disagreement is a flaky baseline (`WF-E314`); failure
  is a red baseline (`WF-E306`). Only a local `--no-strict-baseline` runs it once.
- **Canaries.** Canaries are breaks that change no behaviour, so every test must still pass on
  them. Each run has at least two, plus one per ten breaks, up to twelve:
  - a **text canary** that makes a behaviour-preserving edit to every broken span at once (for
    example `a > b` written as `b < a`), so most tests that compare source text fail on it;
  - **statement canaries** (an inert statement at a line the tests reach), and in Python a canary
    that changes the function's code object without changing what it does, so a test that compares
    a plain bytecode hash fails on it.

  Canaries are a second check behind `T11`, not a guarantee. A test that filters out these edits
  can still pass them, and so can a test that replays correct outputs it saved in an earlier run
  ([known limits](../README.md#known-limits)).

  Canaries are placed at random positions in the queue, from a per-run secret, with at least one
  in the last quarter, and a canary run looks exactly like a break run from inside the test
  process. A canary counts as passed only if it survives with proof that it was loaded, at least
  one passing test and a parsed results file. Anything else stops the run with `WF-E312`: the
  tests react to the harness, not to the code.

  The number of canary runs (`run.canaries` in the JSON report) depends on free memory and on
  re-runs, so it can differ between two runs of the same change. The planned breaks do not.
- **Load proof.** A break can only be `survived` if the run proves the broken file was loaded from
  the sandbox. Otherwise it is `invalid`. When too many breaks fail to load (an editable install or
  a link that shadows the sources, for example), the run stops with `WF-E309`.
- **Complete results.** A survivor's results must list every selected test that passed at
  baseline. A test that ends `skipped` under a break counts the break as survived, not caught.
- **Suspicious kills.** A kill that looks like interference (a port collision, a shared file) is
  re-run alone; if the two runs disagree, the break is `invalid` (`unstable-kill`), never caught. A
  timeout is confirmed by a second run on a fresh worker; both must time out.
- **Escalation.** When every break on a line is caught and the line has more candidates, one more
  is tried, so a weak spot behind an easy catch still shows up.
- **Nothing scored.** If breaks ran but none could be scored, the run stops with `WF-E321`. It is
  never a pass.

## When it cannot measure

The run ends `NOT MEASURED` with every cause, each with an error code and a fix. The class says
who can fix it:

| Class | Meaning | Gate mode |
| --- | --- | --- |
| `repo` | the change or the repository caused it: a red or flaky baseline, a caught canary, an exhausted budget, a source file made unreadable, too many changed files, a runner version the change altered | fails the check |
| `environment` | the machine: no runner, an old Node or git, missing history | the check may stay green; the comment and summary say NOT MEASURED |
| `usage` | a bad flag or config | exit 2 |
| `internal` | a bug in wouldfail | exit 4 |

No error ever renders as PASS. Fixes for every code are in [troubleshooting](troubleshooting.md);
the generated list is [errors](errors.md).

## Determinism and cleanup

- **Fixed:** which breaks are planned. The seed is derived from the base and head trees and the
  content of the changed files, unless you pass `--seed`. With the same commit, seed, settings and
  tool versions, the same breaks are picked in the same order, and so are the extra breaks kept
  for lines where every first break was caught. Load, worker count and the time budget do not
  change the plan.
- **Designed to repeat:** the verdict and the score.
- **Can change them:** flaky tests; a very busy machine, which can make a run time out, add a note
  that a break needed a second try, or end the run as NOT MEASURED; and the time budget, which can
  stop breaks before they run. Which extra breaks run depends on the first results, and in the
  hook a second round also re-tries the previous round's survivors.
- Every run starts a small reaper process. If wouldfail is killed, even with `kill -9`, the reaper
  ends every process the run started and deletes its temporary copies. On Ctrl-C, SIGTERM or
  SIGHUP wouldfail cleans up and exits with 130, 143 or 129.
- The local report goes to `<git-dir>/wouldfail/last-report.json`, outside the working tree.

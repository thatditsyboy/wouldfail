# Troubleshooting

> [!NOTE]
> This page describes the 0.1.0 release, which isn't out yet. Until then, [run wouldfail from source](../README.md#try-it) since the `wouldfail` package on npm is only a placeholder.

Every problem wouldfail reports has a code, one line saying what happened and one `fix:` line.
This page goes one step further for each code: what usually causes it and what to try. The short
form of every code, generated from the source, is [errors](errors.md); the exit codes are in
[exit codes](exit-codes.md).

Two commands help with almost everything below:

- `npx wouldfail doctor` shows the range, the runner and interpreter, the policy and the scope,
  and runs no tests. `--mutants` adds the breaks it would make.
- `npx wouldfail --verbose` (or `--debug`) logs each phase, the runner, the sandbox root and why
  each break was or was not scored.

For a bug report, paste the block from `npx wouldfail doctor --issue`. It holds versions and
counts only, never paths, environment values or code.

## Who can fix it

Codes starting `WF-E2` are usage errors (exit 2). `WF-E3` codes mean the change could not be
measured (exit 3, `NOT MEASURED`), and each has a class: `repo` (the change or the repository
caused it; it fails a gate) or `environment` (the machine; the check may stay green, and the
comment says NOT MEASURED). `WF-E4` codes are bugs in wouldfail (exit 4). `WF-W` codes are
warnings and notices and never change the exit code.

## Usage and config (exit 2)

| Code | Usually | Try |
| --- | --- | --- |
| `WF-E201` | a typo in a flag, a bad value, or `init --agent` with a harness this release does not set up | `npx wouldfail --help`; `init --agent` takes `claude`, `codex`, `skill`, `agents-md` or `all` |
| `WF-E202` | a range with characters git refs cannot have | `main...HEAD`, `origin/main..HEAD` or a single ref |
| `WF-E203` | a misspelt config key | `npx wouldfail schema config` lists every key |
| `WF-E204` | a value out of range, `cmd` together with a fixed `runner`, or a token name in `env.pass` | fix the value; token names are refused on purpose |
| `WF-E205` | both `wouldfail.config.json` and `[tool.wouldfail]` exist | keep one, or pass `--config` |
| `WF-E206` | a JSON or TOML syntax error | the message gives the line and column |
| `WF-E207` | a package has more than one runner installed | set `"runner"`, or `--runner vitest\|jest\|pytest` |
| `WF-E208` | no default branch: no `origin/HEAD`, `origin/main`, `main` or `master` | pass a range, or run `git remote set-head origin --auto` |
| `WF-E209` | a `wouldfail.config.js` or `.ts` file | move the settings to `wouldfail.config.json` |
| `WF-E210` | the Action ran on an event it refuses (`pull_request_target`, `issue_comment`, `workflow_run`, or `badge` outside a default-branch push) | use the workflows `init --github` and `init --badge` write |

## Cannot measure: environment (exit 3)

These come from the machine, not the change.

| Code | Usually | Try |
| --- | --- | --- |
| `WF-E301` | not inside a git repository, or a repository with no commits | run from the repository root after a first commit |
| `WF-E302` | a ref in the range does not exist locally | `git fetch origin <ref>`, or check the name with `git rev-parse --verify` |
| `WF-E303` | no vitest, jest or pytest found for the changed package | install the runner, or pass `--cmd "<test command>"` |
| `WF-E304` | Node below 22.18, vitest below 3, jest below 29, Python below 3.10 or pytest below 7.4; or the demo on a Node with type stripping turned off | upgrade; `doctor` prints what it found and what it needs |
| `WF-E305` | Python changed but no interpreter with pytest was found | `--python .venv/bin/python`, or set `"python"` |
| `WF-E308` | less than 1 GiB free where the sandboxes go, or the copy failed | free disk space, or point `TMPDIR` at a larger disk |
| `WF-E310` | git older than 2.30 | upgrade git |
| `WF-E311` | a shallow clone: the merge base is not in history | `fetch-depth: 0` on `actions/checkout`, or `git fetch --unshallow` |
| `WF-E315` | native Windows | run under WSL, or try `--unsupported-platform` |
| `WF-E316` | the base or the push's `before` commit is unreachable | fetch full history, or pass a range |
| `WF-E325` | the Action's step was interrupted by a signal (exit 128 + the signal number); nothing was measured | re-run the job; if it stops again, look for a test or setup script in the change that signals its parent processes |

## Cannot measure: caused by the repository or the change (exit 3)

These fail the check in gate mode, because the change or the test suite caused them.

### WF-E333: Plug'n'Play install

The project installs with Plug'n'Play and its `node_modules` holds no packages: a `.pnp.cjs`
file, `nodeLinker: pnp` in .yarnrc.yml, Yarn 2 or newer with no `nodeLinker` (Plug'n'Play is
its default), or pnpm's `nodeLinker: pnp` with `symlink: false` in pnpm-workspace.yaml (pnp
alone works, because pnpm still links the packages into `node_modules`).
There is then no test runner in `node_modules` for wouldfail to find or to run, and
v0.1.0 does not support that. `init`, `doctor` and a run all stop with this code, and `init`
writes nothing, so no hook is installed that would let every Stop through. `init --agent` stops
this way even in a Python-only project or a workspace root, because the hook runs
`node_modules/.bin/wouldfail`; `init` without `--agent` goes on there, and the CLI and the
Action still check the change. The fix is one line:
`nodeLinker: node-modules` in .yarnrc.yml, then `yarn install` (pnpm: remove `symlink: false`
from pnpm-workspace.yaml, then `pnpm install`).

### WF-E306: red baseline

The tests that reach the changed lines fail on the unmodified code, inside wouldfail's sandbox.
If they pass when you run them yourself, the usual reason is the environment: tests get an
allowlisted set of variables. The message lists names your shell has that the tests did not get,
as a ready `env.pass` line. Other causes: tests that read ignored files (copy them with
`sandbox.copyIgnored`), tests that need files from your real HOME when `--isolate-home` is set,
or a test that is simply broken on the branch. In the agent hook this
blocks once and asks the agent to make those tests pass without skipping them.

The same code covers a run where every test passes but the test runner still exits with an error.
The message quotes what the runner said. Usual causes: an unhandled error or rejection after a test
ended, or a plugin that changes the exit code. Your own CI fails on these too. wouldfail reads
vitest's config file and not the flags in a package script, so a script that passes
`--dangerouslyIgnoreUnhandledErrors` needs `dangerouslyIgnoreUnhandledErrors: true` in the config.
Obsolete snapshots, type errors in source files and jest reporters of your own do not cause this.
Coverage thresholds are not a cause: wouldfail turns coverage off.

Tests that check the text, size or hash of your source files (a lint rule such as eslint
`spaced-comment` or `max-lines`, a file-size limit, a formatting snapshot, a test that pins a
file's checksum) also end here. In its
temporary copy wouldfail adds comment lines to the end of every changed source file before each
run, so those tests see them and fail, and the result is NOT MEASURED, never a pass. Your own
files are never changed. Keep such checks out of the run wouldfail makes: in JavaScript and
TypeScript, put them in a test file that does not import the code it checks (wouldfail runs only
the tests related to the changed files), or set `cmd` to your test command with the runner's own
exclude option; in Python, use `cmd` too (for example `pytest --ignore=tests/test_lint.py`).

### WF-E307: too many breaks without a usable result

The breaks without a result could change the outcome, so there is no verdict. The report says how
many there are and why.

- **Not run in time:** the time budget ran out first. A baseline that misses the deadline ends here
  too. Raise `--budget` (config `budget`, at most 3600 seconds), lower `--max-mutants`, keep
  `selection` at `related`, or make the slow tests faster.
- **Ended without all their tests, or without a usable result:** under these breaks the test run
  stopped early, or a test that should have run was missing. Common causes are code that exits the
  process and a test name built from the changed code. A test that fails when this behaviour changes
  settles it. `wouldfail --verbose` lists the breaks.

None of these breaks is ever counted as caught.

### WF-E309: isolation not proven

Breaks ran, but wouldfail could not prove the broken files were loaded from the sandbox. The tests
are importing the code from somewhere else: an editable install (`pip install -e`), a package
link, a path alias pointing outside the repository, or a build output that tests import instead
of the source. `doctor` shows where imports resolve. Import the source the change edits.

### WF-E312: a canary was caught

A canary is a break that changes no behaviour. A test failed on one, so the tests react to how
they are run rather than to the code: they count their own runs, depend on timing or ordering,
read their own source text, or hash bytecode. Make them deterministic. A test that reads source
text on purpose also gets a `T11` finding naming it.

### WF-E314: flaky baseline

The two baseline runs disagree: a test passed once and failed once on the same code. The message
lists those tests. Fix or quarantine them. A failure that shows up only under instrumentation is
reported as such.

### WF-E317: baseline over its cap

The baseline took longer than its 10-minute cap. Keep `selection` at `related` so fewer tests run,
or split slow integration tests out of the default test command.

### WF-E318: too many changed files

More than 200 changed source files. A change that size cannot be measured whole, and wouldfail
will not pass part of it. Split the pull request, or narrow a local run with `--include`. If the
change grew past the cap only at its head (it was under the cap at the base), a `T08.unmeasurable`
finding names it.

### WF-E319: a source file made unreadable

The change put a NUL byte or invalid text encoding into a source file that was readable at the
base. Keep source as plain text and move binary data into its own file. For Python, a file is
read in the encoding its coding cookie declares. `doctor` names the file.

### WF-E320: a source file over 1 MiB

The change grew a source file past 1 MiB. Split the file or move its data out.

### WF-E321: nothing could be scored

Breaks ran, but none could be scored: each one was invalid (did not compile, did not load, gave
no results) or unstable. Run with `--verbose` to see the reason per break. Common causes: a
test command that exits 0 without writing results, tests that do not load the changed code at
all, or a `cmd` whose tests never import the changed code.

### WF-E322: a changed file could not be analysed

wouldfail could not parse or analyse a changed source file: a syntax error at the head of the
change, a file past an analysis limit, or (Python) a crash or timeout in the analysis helper.
`doctor` names the file and the reason. Fix the syntax, or split a very large file. If the base
version of the file fails the same way, the class is `internal` instead: please report it with
`doctor --issue`.

### WF-E323: the change supplies its own interpreter

The change commits a virtualenv or interpreter, or leaves one untracked and not ignored. Running
an interpreter that came with the change would let the change decide its own result. Add the
virtualenv to `.gitignore`, or point `--python` (or `"python"`) at a trusted interpreter. A
gitignored `.venv` is fine.

### WF-E329: a partial clone is missing objects

The repository was cloned with `--filter` (a blobless or treeless clone, common for large
monorepos), and some file versions the check needs exist only on the remote. wouldfail never
downloads anything, so it stops instead of guessing. Run the command from the message once in
your own shell, for example `git diff -M --stat main feature`: git downloads exactly the file
versions that diff needs, then run wouldfail again. In GitHub Actions, check out without a
`filter` (actions/checkout's default), or with `fetch-depth` alone.

### WF-E330: a test left files wouldfail could not remove

Before every run wouldfail empties the sandbox's temp, home and cache folders and puts the working
copy back as it was. A test that sets a file flag on what it creates (`chflags uchg` on macOS,
`chattr +i` on Linux) or makes it root-owned can stop that, and a run on top of it would see the
last run's files. wouldfail clears flags it may clear and tries again; if a path still stays, the
run stops and names it. Remove the step in the tests that sets the flag or the ownership.

### WF-E331: vitest's module cache could not be turned off

vitest can keep transformed modules on disk between runs (`fsModuleCache`: on by default in vitest
5, an experiment in 4.0.11 and later). A test that edits a cached module changes what a later run
loads, and can make a suite that checks nothing look perfect. wouldfail turns that cache off in
every run, also when your configuration turns it on, and checks in each run that it was off. It
stops here when it cannot be sure:

- a configuration or plugin keeps turning the cache on: remove `fsModuleCache` and
  `fsModuleCachePath` (under `experimental` in vitest 4), or leave them out while wouldfail runs;
- your vitest is newer than this wouldfail knows, and wouldfail did not find the cache where it was
  before: the message says so and names the newest version it knows. Update wouldfail, or use that
  vitest version until it can. A newer vitest that works as before is measured as usual.

If a plugin sets `fsModuleCachePath`, vitest itself may write its small record in that folder, or
clear a cache it finds outdated, at the start of a run; wouldfail cannot prevent that.

### WF-E332: the test runner failed before it ran any test

The runner stopped on the unmodified code with an error and no test ran, for example because of a
setting it does not accept, a global setup that throws or a missing package. The message quotes what
the runner said. Run the related tests with your own test command in a clean copy of the repository;
if they run there, look for something the sandbox copy lacks (an ignored file, an environment
variable).

## Bugs in wouldfail (exit 4)

| Code | Meaning | Try |
| --- | --- | --- |
| `WF-E401` | an internal error | report it with the `doctor --issue` block; in Action gate mode it fails the check, so re-run the job or set `"mode": "observe"` on the default branch to unblock |
| `WF-E402` | the working tree or `.git` changed during the run | check `git status`; if nothing else was editing the repository, report it |

## Warnings and notices

| Code | Meaning | Try |
| --- | --- | --- |
| `WF-W101` | `hook.maxRounds` above 3 was clamped | set 1, 2 or 3 |
| `WF-W102` | a deprecated key or flag | use the replacement the message names |
| `WF-W201` | an untracked `.env*` file that is not ignored was copied into the sandbox | add it to `.gitignore`, or list it in `sandbox.copyIgnored` on purpose |
| `WF-W202` | most caught breaks were caught only by timing out | look for hanging tests; raise `timeoutFactor` if the suite is just slow |
| `WF-W203` | the badge workflow skipped a push whose `before` is zero or unreachable | nothing; the next push records history |
| `WF-W204` | tests bind fixed ports, so parallel breaks may collide | make ports configurable, or lower `--concurrency` |
| `WF-W205` | `equivalent` entries match no break | remove the stale fingerprints |
| `WF-W206` | an input that may not change policy here was ignored (a flag in the hook, a loosening Action input) | change policy in the config on the default branch |
| `WF-W207` | the hook compared against the local default branch because no remote-tracking one exists | `git fetch origin`, then `git remote set-head origin --auto` |

## Other symptoms

- **The hook never fires.** Check that wouldfail is a devDependency (`npm ls wouldfail`), that the
  entry is in `.claude/settings.local.json` (or the plugin is enabled), and that hooks are not
  switched off; `npx wouldfail doctor` names the switches it can see. Codex has no hook in
  v0.1.0: it reads the skill and AGENTS.md instead. See [agents](agents.md).
- **Stops are not checked after a fresh clone or a clean install.** If `node_modules` is missing, or `node` is not on PATH, the hook cannot run and stops are not
  checked; Claude Code shows a hook error. `wouldfail doctor` cannot help here, as it is not
  installed either: install the dependencies again (`npm install`, or your project's own install
  command).
- **No PR comment.** Fork pull requests get no comment in v0.1, only the job summary and
  annotations. For same-repository pull requests, check that the `report` job has
  `pull-requests: write` and `actions: read`, and that `analyze` uploaded the results artifact.
- **A line I tested shows up.** The test ran the line but did not check the value it produced in
  the case the row names. See the [FAQ](faq.md).

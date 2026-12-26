# Getting started

> [!NOTE]
> This page describes the 0.1.0 release, which isn't out yet. Until then, [run wouldfail from source](../README.md#try-it) since the `wouldfail` package on npm is only a placeholder.

This page takes you from nothing to a first result on your own branch, then points at the next
step: the pull request check, the agent hook, or a config file.

## What you need

- Node 22.18 or newer and git 2.30 or newer, on macOS or Linux. On Windows, WSL should work
  but is not tested in v0.1.0; native Windows is refused with `WF-E315`.
- A test suite wouldfail can drive: vitest 3 or newer, jest 29 or newer, or pytest 7.4 or newer
  on Python 3.10 or newer. Any other runner works through `--cmd "<test command>"`, with less
  precise test selection.
- The JS test runner in `node_modules`. Yarn Plug'n'Play (Yarn 2 and newer by default) is not supported in
  v0.1.0 and stops with `WF-E333`: set `nodeLinker: node-modules` in .yarnrc.yml, then run
  `yarn install`. pnpm's `nodeLinker: pnp` works, as it still links the packages into
  `node_modules`, but not together with `symlink: false`.
- A git repository with a default branch (`main` or `master`, or `origin/HEAD`).

Nothing else: no account, no config file, no network after the package is installed.

## 1. See it work on the bundled example

```sh
npx wouldfail --demo
```

The demo copies a small retry-with-backoff module and an agent-style change to it into a private
temp directory, checks the change, prints the report and deletes the copy. It touches nothing in
your current directory. The change looks tested (every test passes) but several of its lines
can be broken without any test failing, and the report lists them. The demo exits 0 whatever the
verdict.

## 2. Look before you run

On a branch with changes (committed, uncommitted or untracked), from the repository root:

```sh
npx wouldfail doctor
```

`doctor` runs no tests. It shows the range it would check, the runner and interpreter it found,
the policy it would apply, and which changed files are in scope and why. Add `--mutants` to list
every break it would make, or use `npx wouldfail --dry-run`, which prints the same list in the
format you pick.

If `doctor` reports a problem (no runner found, no default branch, a config error), it names the
error code and the fix. See [troubleshooting](troubleshooting.md).

## 3. Run the check

```sh
npx wouldfail
```

wouldfail diffs your work against the merge base with the default branch, runs the tests that
reach the changed lines twice on the unmodified code, then makes one small break at a time in a
copy of the repository and runs the tests that reach it. wouldfail never writes to your working
tree, and in `.git` only to `.git/wouldfail/` (the last report); the tests it runs can still change your installed dependencies, as in any test run. To check committed work only, pass a range:

```sh
npx wouldfail main...HEAD
```

The report leads with one word, `PASS`, `WARN`, `FAIL` or `NOT MEASURED`, and the score as a
fraction: `test strength 4/13 (30%)` means 13 breaks were scored and the tests caught 4. Then come
tamper findings (tests weakened in the same change) and one row per line where a break went
unnoticed. [Reading the report](reading-the-report.md) explains every part.

The exit code follows the verdict: 0 for a pass, 1 for a fail (and for a warn if you set
`failOn` to `warn`), 3 when the change could not be measured. See [exit codes](exit-codes.md).

## 4. Fix what it found

A survivor row reads like this:

```text
survived  src/retry.ts:7:15   attempt > maxAttempts  →  attempt >= maxAttempts   boundary   ran: retry.test.ts
```

It means: when `>` became `>=` on line 7, every test in `retry.test.ts` still passed. No test
pins down what happens when `attempt` equals `maxAttempts`. Add that case to the test, with an
assertion on the exact result, and run `npx wouldfail` again. The row goes away when a test fails
on the break.

Do not change the source just to make a row disappear, and do not skip, loosen or delete tests:
those show up as tamper findings in the same report. If a break truly cannot change behaviour,
mark it equivalent instead ([suppressing](suppressing.md)).

## 5. Pick an output

| You want | Run |
| --- | --- |
| The terminal report (default) | `npx wouldfail` |
| The JSON report on stdout | `npx wouldfail --format json` |
| A preview of the pull request comment | `npx wouldfail --format markdown` |
| The message a coding agent reads | `npx wouldfail --format agent` |
| Any format on stdout, and the JSON report in a file | `npx wouldfail --output wouldfail.json` |

Every run also writes the JSON report to `<git-dir>/wouldfail/last-report.json`, outside the
working tree; `npx wouldfail report-path` prints where. The JSON format is described by
`npx wouldfail schema report`.

## 6. Make it part of your workflow

- **Pull requests:** `npx wouldfail init --github` writes `.github/workflows/wouldfail.yml`. It
  starts in observe mode: it comments but does not fail the check on the score. See
  [GitHub Action](github-action.md).
- **A README badge:** `npx wouldfail init --badge` writes the badge workflow and prints the
  snippet to paste.
- **Coding agents:** `npx wouldfail init --agent claude` (or `codex`, `skill`, `agents-md`, or
  `all`) installs the hook or the instructions. See [agents](agents.md).
- **Settings:** `npx wouldfail init --config` writes a commented `wouldfail.config.json` with the
  defaults. See [configuring](configuring.md).

`init` prints every file it writes, never overwrites one without `--force`, and shows the plan
without writing anything with `--dry-run`. Agent setup adds wouldfail as an exact devDependency
first, so hooks run your pinned copy; `--no-install` skips that and prints the install command.

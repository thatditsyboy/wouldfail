# GitHub Action

> [!NOTE]
> This page describes the 0.1.0 release, which isn't out yet. Until then, [run wouldfail from source](../README.md#try-it) since the `wouldfail` package on npm is only a placeholder.

`thatditsyboy/wouldfail-action` runs wouldfail on pull requests and, optionally, keeps a
test-strength badge for the default branch. `npx wouldfail init --github` writes the pull request
workflow (Template A) and `npx wouldfail init --badge` the badge workflow (Template C), both with
every action pinned to a full commit SHA. The Action's own repository README shows both files.

- [Set it up](#set-it-up)
- [Modes](#modes)
- [Inputs](#inputs) and [outputs](#outputs)
- [Inputs only tighten the base-branch policy](#inputs-only-tighten-the-base-branch-policy)
- [Observe and gate](#observe-and-gate)
- [When wouldfail cannot measure](#when-wouldfail-cannot-measure)
- [Pull requests from forks](#pull-requests-from-forks)
- [Security model](#security-model)
- [Badge](#badge)
- [Pinning and releases](#pinning-and-releases)

## Set it up

1. Run `npx wouldfail init --github` and commit `.github/workflows/wouldfail.yml`. Every action in
   it is pinned to a full commit SHA. `init` picks the install step from the repository and prints
   it before writing anything: `npm ci`, `pnpm install --frozen-lockfile` or `yarn install
   --immutable` (`--frozen-lockfile` for Yarn Classic) through Corepack, `bun install
   --frozen-lockfile` with `oven-sh/setup-bun`. A frozen install needs the package manager's own
   lockfile; without one `init` writes the install that may create it and says so: `npm install`,
   `pnpm install --no-frozen-lockfile`, `yarn install --no-immutable` (Yarn Classic: `yarn
   install`), `bun install`. For a Python project it writes `actions/setup-python` with `uv sync`
   (when there is a `uv.lock`, through `astral-sh/setup-uv`), `pip install -e ".[test]" pytest`
   for an installable project, or `pip install -r` the requirements file when `pyproject.toml`
   holds only `[tool.*]` tables. A repository with both gets both, Node first. The step sits after
   `precheck` and before `analyze`.
2. Add the line `init` prints to `.github/CODEOWNERS` (it covers `.github/workflows/`), and turn on
   "Require review from Code Owners" in a ruleset or branch protection. Without it, a pull request
   can edit its own copy of the workflow (see [Security model](#security-model)).
3. Make **wouldfail / analyze** a required status check.
4. Open a pull request. The workflow starts in observe mode: it comments, annotates and writes the
   job summary, and the score never fails the check. A tamper error found by `precheck` fails the
   job in either mode.
5. When the comments look right, set `"mode": "gate"` in `wouldfail.config.json` on the default
   branch (see [configuring](configuring.md)). From the next pull request on, a `FAIL` fails the
   check.
6. Optionally, `npx wouldfail init --badge` writes the badge workflow (see [Badge](#badge)).

## Modes

Every step sets `mode`. The four modes run in two kinds of job:

| Mode | Job | Permissions | What it does |
| --- | --- | --- | --- |
| `precheck` | `analyze`, **before any install step** | `contents: read`, no token | Resolves the range, the scope and the tamper rules with hardened git. For a change to Python files it also runs a system `python3` 3.10+ from `/usr/bin`, `/bin`, `/usr/local/bin` or `/opt/homebrew/bin` (never from `PATH`, never Apple's `/usr/bin/python3` launcher on macOS) to read the tests; no other process. Without one, the Python tamper rules run in `analyze`, after your install step, and the job summary says so. Fails the job on any tamper error, including changes to install-time surfaces (`T08.install`: lifecycle scripts, `packageManager`, `.npmrc`, `.yarnrc.yml`, `.pnpmfile.cjs`, lockfile entries outside the registry, `.github/actions/**`, and workflow changes to a job that runs tests or wouldfail). Adding or bumping a dependency from the registry is never a finding. |
| `analyze` | `analyze`, after the install step | `contents: read`, no token | Runs wouldfail with the policy from the base branch, writes `$RUNNER_TEMP/wouldfail/results.json`, sets the outputs, writes the job summary and at most 10 warning and 10 error annotations, and applies the gate. **"wouldfail / analyze" is the required check.** |
| `report` | `report`, same-repository pull requests only | `actions: read`, `pull-requests: write`; no checkout | Downloads the results artifact, validates it strictly, and posts or updates one sticky comment. It never runs repository code and never fails on the verdict. |
| `badge` | `badge`, pushes to the default branch only | `actions: read`, `contents: write`; no checkout | Appends the result to `history.json` and rewrites `badge.json` on the `wouldfail-data` branch in one commit. |

`precheck` and `analyze` first move aside anything already at `$RUNNER_TEMP/wouldfail/`, and every
way they end, a signal or a crash included, leaves a `results.json` of their own: the result, the
precheck's tamper findings, or an error. Each writes a fresh nonce into that file (`run.nonce`)
and into its `run-nonce` output, after its last child process has exited. The templates pass the
output to `report` and `badge` as a job output; they use no `results.json` without that nonce.

`analyze` and `precheck` refuse `pull_request_target`, `issue_comment` and `workflow_run`
(`WF-E210`): those events carry privileged tokens. `badge` refuses every event except a push to
the default branch.

## Inputs

These match [`action.yml`](https://github.com/thatditsyboy/wouldfail-action/blob/main/action.yml).

| Input | Modes | Default | Description |
| --- | --- | --- | --- |
| `mode` | all | required | `precheck`, `analyze`, `report` or `badge` |
| `gate-mode` | analyze | unset | `observe` or `gate`. Unset means the base-ref config `mode`, else `observe`. May only tighten the base-ref policy. |
| `fail-on` | analyze | base-ref policy | `fail` or `warn`: the lowest verdict that fails the job in gate mode. May only tighten. |
| `warn-below` | analyze | base-ref policy | A score below this is `warn` (`80` or `0.8`). May only tighten. |
| `fail-below` | analyze | base-ref policy | A score below this is `fail` (`60` or `0.6`). May only tighten. |
| `min-mutants` | analyze | base-ref policy | Fewest scored mutants for a score verdict. May only tighten (lower). |
| `max-mutants` | analyze | base-ref policy | Most mutants per run (1-1000). May only tighten (raise). |
| `budget` | analyze | base-ref policy | Wall-clock budget in seconds (10-3600). May only tighten (raise). |
| `fail-on-error` | analyze | `false` | `true` fails the job in gate mode on an environment error the change did not cause. Repo-caused and internal errors fail a gate regardless. |
| `annotations` | analyze | `true` | Line annotations for survivors and tamper errors (at most 10 each). |
| `working-directory` | analyze, precheck | `.` | Directory inside the workspace to run in (monorepos). |
| `comment` | report | `true` | Post or update the sticky pull request comment. |
| `badge-branch` | badge | `wouldfail-data` | Branch that holds `history.json` and `badge.json`. Never the default branch or a branch under `.github/`. |
| `github-token` | report, badge | none | Pass `${{ github.token }}`. `precheck` and `analyze` never use a token. |
| `run-nonce` | report, badge | none | Pass the analyze job's `run-nonce` output (`${{ needs.analyze.outputs.run-nonce }}`). Without it, or with another run's, the results are NOT MEASURED. |

## Outputs

Set by `analyze` (FR-66; `run-nonce` by `precheck` too). They are produced inside the pull
request's own job, so they are **advisory**: see [Security model](#security-model).

| Output | Value |
| --- | --- |
| `verdict` | `pass`, `warn`, `fail` or `error` (`summary.verdict`) |
| `error-class` | `repo`, `environment`, `usage` or `internal` when the verdict is `error`, else empty |
| `score` | caught / scored as a fraction from 0 to 1, or empty when nothing was scored or the run is NOT MEASURED |
| `caught` | mutants caught (killed or timed out) |
| `scored` | mutants scored |
| `survived` | mutants no test noticed |
| `tamper-errors` | tamper findings at error severity |
| `tamper-warnings` | tamper findings at warn severity |
| `report-path` | the literal text `$RUNNER_TEMP/wouldfail/results.json`, or empty when nothing was measured |
| `run-nonce` | the nonce in the `results.json` the step wrote, `<run id>.<run attempt>.<32 hex>`; unset when it wrote none |

`report-path` is deliberately not an absolute path (no runner path appears in any output). Expand
it in a shell step, where `$RUNNER_TEMP` is set:

```yaml
- if: steps.wf.outputs.report-path != ''
  run: jq .summary "$RUNNER_TEMP/wouldfail/results.json"
```

## Inputs only tighten the base-branch policy

The workflow file is part of the pull request, so its inputs cannot be trusted to loosen the
policy committed on the base branch. Each policy input applies only when it is at least as strict
as the base-ref config. A loosening input (for example `gate-mode: observe` when the base config
says `gate`, or `fail-below: 0`) is ignored: the run prints notice `WF-W206` naming the input,
uses the base-ref value, and reports one `T08.input` tamper error. A tightening input applies with
no finding.

## Observe and gate

The effective mode is decided in this order (R23):

1. the `gate-mode` input, when it is set and does not loosen the base-ref policy;
2. else `mode` in the base-ref `wouldfail.config.json` (or `[tool.wouldfail]` in `pyproject.toml`);
3. else `observe`.

A change to the config in the pull request itself never changes the mode for that pull request.

When `analyze` fails before it has read the base-ref policy (a base-ref config that does not
validate, such as an unknown key `WF-E203` or a bad value `WF-E204`, or a git error), it never
falls back to observe. It reads only the base-ref `mode` key, leniently, and applies the table
below with that mode. When `gate-mode: gate` is set, the base-ref `mode` is `gate`, or the mode
cannot be read at all, the step fails with the error's exit code (2 for a usage error, the same as
a malformed input).

- **Observe:** `analyze` never fails the job on the verdict or on an error it cannot measure. The
  comment and summary still show the verdict. The `precheck` step fails the job on a tamper error
  in either mode.
- **Gate:** `analyze` fails the job when the verdict is at or above `fail-on`, on a tamper error,
  on any repo-caused error, and on any internal error (a wouldfail bug).

## When wouldfail cannot measure

**No error ever renders as PASS. In gate mode a repo-caused error fails the check; an environment
error the change did not cause may leave the check green (unless `fail-on-error: true` is set),
and the comment and summary say NOT MEASURED.**

| Context | Environment error | Repo-caused error | Internal error |
| --- | --- | --- | --- |
| `analyze`, gate | the step fails only with `fail-on-error: true`; comment and summary show ⚪ NOT MEASURED, the reason and the fix | **the step fails regardless of `fail-on-error`**; ⚪ NOT MEASURED | **the step fails regardless of `fail-on-error`**; ⚪ NOT MEASURED |
| `analyze`, observe | never fails; ⚪ NOT MEASURED | never fails; ⚪ NOT MEASURED, with the cause at the top of the comment | never fails; ⚪ NOT MEASURED |
| `badge` | no history entry | no history entry | no history entry |

An internal error (`WF-E4xx`) is a bug in wouldfail, but a change can provoke one, so in gate mode
it fails the check closed. The fix line in the comment and summary says it is a wouldfail bug and
links the issue tracker; to unblock the pull request, re-run the job, or set `"mode": "observe"`
in `wouldfail.config.json` on the default branch until a fixed release is out. One internal case
is not a bug and is exempt: `WF-E322` when the base branch already fails to analyse the file the
same way. It is gated like an environment error (green unless `fail-on-error: true`, NOT
MEASURED).

A step that a signal stops (a cancelled job, or a test or script in the pull request that
signals wouldfail) fails in both modes with `WF-E325` and exit code 128 plus the signal number
(143 for `SIGTERM`, 130 for `SIGINT`, 129 for `SIGHUP`), and its `results.json`, comment and
summary say NOT MEASURED. A step killed
outright writes nothing and its job fails; `report` then says NOT MEASURED with the job's state.

For an error found while running the tests, the comment names up to three failing tests, or
the module or file the first failure could not find, and the `analyze` job log has every cause's
full message in the group "wouldfail: why this run was not measured". Both are text from the pull
request: the comment shows it only as code, and the log neutralises workflow commands, line
breaks and terminal escapes.

wouldfail runs JavaScript tests on the Node that runs wouldfail (`node-version` in the
workflow). When a change makes the project's declared Node (`engines.node`, `.nvmrc`,
`.node-version`, `.tool-versions`) exclude that Node, the run is still measured, and the comment,
summary and log carry notice `WF-W209` ("measured on Node 24.x, but this change declares 16; set
node-version to match"). It never fails the check. A declaration the base branch already had is
not repeated.

Whether an error is repo-caused follows its cause, not its code: an error is `repo` when the
change altered what it depends on (runner or interpreter versions, `engines`, `.nvmrc`,
`.python-version`, `requires-python`, the number or size of changed files) and `environment`
otherwise. Examples of repo-caused errors: tests that fail or flake on unmodified code
(`WF-E306`, `WF-E314`), tests that react to the mutation harness (`WF-E312`), too many breaks
without a usable result, often because of slow tests (`WF-E307`). The outputs carry `verdict=error` and `error-class`. Tamper findings are
still computed and shown, and a tamper error still fails a gate. Every code is listed in
[errors.md](errors.md).

## Pull requests from forks

On `pull_request` events from forks GitHub gives the workflow a read-only token, so the `report`
job is skipped (its `if:` requires a same-repository pull request). Fork pull requests get the job
summary and the annotations from `analyze`, which needs no token. There is no comment.

Never switch the trigger to `pull_request_target` to get comments on forks: that runs the fork's
code with a write token. A fork-comment recipe (Template B) does not ship in v0.1.0. For public
repositories, also turn on Settings → Actions → "Require approval for all external contributors":
mutation runs are CPU-heavy.

## Security model

- **Tests never run next to a write token (SEC-01).** `precheck` and `analyze` run in a job with
  `contents: read`; `report` and `badge` run in separate jobs that never check out or run
  repository code.
- **`analyze` takes no token (SEC-02)** and removes `GITHUB_TOKEN`, `GH_TOKEN`, `ACTIONS_*` and the
  `GITHUB_ENV`/`GITHUB_OUTPUT`/`GITHUB_PATH`/`GITHUB_STATE`/`GITHUB_STEP_SUMMARY` variables from
  every child process. In Action mode `git` and `ps` are run by absolute path from a fixed list,
  never from a `PATH` entry under the workspace, `$RUNNER_TEMP` or `$HOME`.
- **Checkouts drop their credentials (SEC-03).** The templates use `persist-credentials: false`.
- **Analyze outputs are advisory (R-PM8).** Removing variables is not a boundary against code
  running as the same user: a test can read an ancestor process's environment, and hosted runners
  give that user `sudo`. So the outputs, the annotations and the results artifact are produced
  inside the pull request's own job and are advisory. The `report` and `badge` jobs read the
  `analyze` job's conclusion from the GitHub API and never render PASS over a failed or cancelled
  `analyze` job, and they use only a `results.json` that carries the `run-nonce` this run's step
  wrote after its tests had finished, so a file a test planted is NOT MEASURED. Code from the
  change that runs outside wouldfail's own test processes, in an install step or after the
  analyze step, is the documented same-user limit: it can rewrite the artifact after the step, or
  force NOT MEASURED with a green check during it (fill the disk, kill the analysis helper),
  unless `fail-on-error: true` is set.
  On a persistent self-hosted runner, an earlier pull request could have left a planted `python3`
  in a user-writable directory (`/usr/local/bin`, `/opt/homebrew/bin`) that a later run then
  trusts. Use ephemeral runners.
  `precheck` reports changes to install-time surfaces first; its Python install rules (`setup.py`
  for `pip install -e .`) land with the Phase 5 tamper rules before v0.1.0. The required check is
  the `analyze` job's own conclusion.
- **The gate is authoritative only with code-owner review on workflows (R-PM3).** On
  `pull_request` events GitHub runs the pull request's copy of the workflow, so a pull request can
  edit or remove the wouldfail steps, and then no finding exists at all. Add
  `.github/workflows/` to CODEOWNERS (`init --github` prints the line) and turn on "Require review
  from Code Owners" in a ruleset or branch protection. Without that, treat the result on a pull
  request that changes a workflow as advisory; the comment and summary say so with a banner
  whenever the pull request changes CI, test or wouldfail configuration (SEC-62).
- **Organizations (SEC-64)** can run wouldfail as a ruleset-required workflow from a central
  repository, so a pull request cannot edit or delete the gate.
- **A shared token is a shared identity (R-QA25).** An agent that holds a person's own GitHub
  token is indistinguishable from that person: anything that person can approve or merge, the
  agent can too. Give agents their own identity and keep them out of CODEOWNERS.

## Badge

Template C (`wouldfail init --badge`) runs on pushes to the default branch only. Its `analyze`
job checks out `${{ github.sha }}` and measures `before...after`; a zero or unreachable `before`
(the first push, a force-push) skips the run with notice `WF-W203`. The `badge` job then commits
`history.json` (the last 20 results) and `badge.json` to the `wouldfail-data` branch in one Git
Data API commit, under the `wouldfail-badge` concurrency group. It touches no other file and
refuses a badge branch that is the default branch, `gh-pages`, protected, or holds any file other
than those two (`WF-E201`); it never replaces such a branch's tree.

The `badge` job runs after a failed `analyze` job too (`if: ${{ !cancelled() }}`), so a push that
fails a gate is recorded and the badge is not biased upward. It uses the results only when they
are for the pushed commit, carry this run's `run-nonce`, and the `analyze` job's conclusion
vouches for the verdict (a failed job never for a pass). Otherwise the badge says `unknown` and
the history is unchanged. With no results, or results that scored nothing (a precheck failure,
`WF-W203`), the badge is left as it was.

Embed the badge through shields.io's endpoint badge:

```markdown
![test strength](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/wouldfail-data/badge.json)
```

Pair Template C with a ruleset on the default branch that blocks force-pushes and deletion, so
the history matches what was merged. Merge queues (`merge_group`) are not supported in v0.1.

## Pinning and releases

Pin the Action to a full commit SHA with the version as a comment, as `init` writes it. The
floating `v0` tag is mutable: it moves to each non-breaking `0.x` release. Releases of
`thatditsyboy/wouldfail-action` are immutable, and each release commit is rebuilt from the
matching tag of this repository and compared byte for byte before it is tagged; see
[CONTRIBUTING.md](../CONTRIBUTING.md#releasing-the-action).

# Configuring wouldfail

> [!NOTE]
> This page describes the 0.1.0 release, which isn't out yet. Until then, [run wouldfail from source](../README.md#try-it) since the `wouldfail` package on npm is only a placeholder.

wouldfail needs no config. This page is a walkthrough of the settings people change most, and of
where a setting is read from, which matters more than its value. Every key, type and default is in
the generated [config reference](config.md); every flag is in the [CLI reference](cli.md).

## Where config lives

One file at the repository root, either of:

- `wouldfail.config.json`, JSON with comments and trailing commas, or
- a `[tool.wouldfail]` table in `pyproject.toml`.

Both at once is an error (`WF-E205`). Config is data only: an executable file such as
`wouldfail.config.js` is refused (`WF-E209`), and an unknown key is an error (`WF-E203`), so a
typo never passes silently. `npx wouldfail init --config` writes a commented file with every
common key at its default and a `$schema` line, so editors can complete and check it.
`npx wouldfail schema config` prints the same schema.

## Which config applies

| Where wouldfail runs | Config it reads | Flags |
| --- | --- | --- |
| Your terminal (`npx wouldfail`) | the working tree's file, or `--config <path>`, or `--policy-from <ref>` | applied on top |
| The GitHub Action | the file on the pull request's **base** branch | Action inputs may only tighten it |
| An agent hook | the file on the **default** branch, resolved by wouldfail itself | ignored, with notice `WF-W206` |

Locally you are the reviewer, so your working tree wins. In the Action and the hook, the change
under review cannot loosen its own check: a pull request that lowers a threshold, turns a tamper
rule off or widens `exclude` gets a `T08 error` finding, and the base branch's value applies until
the change is merged. To change policy for pull requests, merge the config change first. The full
list of loosening routes is the [inventory](suppressing.md#inventory).

## A typical file

```jsonc
{
  "$schema": "https://unpkg.com/wouldfail@<version>/schema/config.v1.json",
  // Make the pull-request check blocking. Unset: the CLI gates and the Action observes.
  "mode": "gate",
  "thresholds": { "warnBelow": 80, "failBelow": 60, "minMutants": 5 },
  // Generated clients are tested elsewhere.
  "exclude": ["src/generated/**"],
  "env": { "pass": ["DATABASE_URL"] }
}
```

The same in `pyproject.toml`:

```toml
[tool.wouldfail]
mode = "gate"
exclude = ["src/generated/**"]

[tool.wouldfail.thresholds]
warnBelow = 80
failBelow = 60
minMutants = 5
```

## Common tasks

### Observe first, then gate

The CLI gates by default; the Action observes by default. Start the Action in observe mode, read a
few comments, then set `"mode": "gate"` on the default branch. `failOn` picks the lowest verdict
that fails in gate mode: `"fail"` (the default) or `"warn"`. In observe mode the exit code is
always 0, but the report and comment still show the verdict.

### Tune the thresholds

`thresholds.warnBelow` and `thresholds.failBelow` take a percentage (`80`) or a fraction (`0.8`).
The score is compared as an exact fraction, and `warnBelow` must be at least `failBelow`. Below
`thresholds.minMutants` scored breaks the score alone gives no verdict, because a percentage of
three breaks says little. `thresholds.fileFloor` (default `"warn"`) makes any changed file with
breaks scored and none caught at least a warn; `"fail"` is stricter and `"off"` drops the floor.

### Pick the runner

`runner` is `"auto"` by default and is detected per package from your dependencies. Set it when
detection is ambiguous (`WF-E207`), or use `cmd` for any other test command:

```jsonc
{ "cmd": "npm run test:unit" }
```

With `cmd`, wouldfail cannot ask the runner for the tests that reach a line, so each break runs
the whole command. `cmd` is ignored from the working tree in hook and Action mode, like every
policy key.

### Limit the scope

`include` (default `["**"]`) and `exclude` take globs over changed files. Built-in exclusions
already skip generated, vendored, minified, binary and oversized files and config files; every
excluded file is listed in the report with its reason. By default, test files are
`*.test.*`, `*.spec.*`, `__tests__/`, Python's `test_*.py`, `*_test.py` and `conftest.py`. A
changed Python file under `tests/` that is none of these counts as a test helper only when tests
mention it by name and nothing else in the repository does; otherwise it is measured as source.
Other test helper folders, such as `test/support/`, are measured as source by default.
`testPatterns` replaces all of these defaults, so it can add those folders, for layouts they miss.

### Give tests what they need

Tests get an allowlisted environment. If they need a variable, name it:

```jsonc
{ "env": { "pass": ["DATABASE_URL", "MYAPP_*"] } }
```

Known token names are refused even when named (`WF-E204`). A red baseline in the sandbox prints
the exact `env.pass` line for names your shell has and the tests did not get. Ignored files the
tests read (a local `.env.test`, fixtures under an ignored folder) can be copied into each
sandbox with `sandbox.copyIgnored`. `--isolate-home` gives tests a temporary HOME and TMPDIR.

### Python interpreter

wouldfail looks for the interpreter in this order: `--python` or `python` in the config, an
active virtualenv (`$VIRTUAL_ENV`), a `.venv` or `venv` folder in the package or the repository,
Poetry's environment when the project has a `poetry.lock`, then `python3` and `python` on PATH.
`wouldfail doctor` shows which one it picked, with its version and the step that found it, and
why it runs pytest, for example `runner: pytest 8.4.2 (configured in pyproject.toml; interpreter:
.venv/bin/python 3.12.13, from the repository's .venv)`; with no pytest configuration it says
`assumed; no pytest configuration found`. An interpreter or virtualenv that the change itself adds to git, or leaves untracked
and not ignored, is refused with `WF-E323` by both `wouldfail` and `wouldfail doctor`, before it
is ever run.

### Time and size

| Key | Default | Notes |
| --- | --- | --- |
| `maxMutants` | `50` | breaks per run, hard ceiling 1000 |
| `maxMutantsPerLine` | `2` | every line gets one before any gets a second |
| `budget` | `300` | wall-clock seconds; breaks not run in time are `not-run`, never caught |
| `concurrency` | `"auto"` | parallel sandboxes |
| `timeoutFactor`, `minTimeout` | `3`, `5` | when a break counts as a hang |
| `selection` | `"related"` | `"all"` runs every test for every break |

Lowering `maxMutants`, `maxMutantsPerLine` or `budget` in a pull request is loosening, and so is
changing `selection`, `timeoutFactor` or `minTimeout`: each is a `T08` finding, and the base
branch's value applies.

### Skip calls that are not worth testing

`skipCalls` lists callee patterns whose call statements are never broken, for example
`["metrics.*", "tracer.span"]`. Logging calls are skipped already. The first segment may not be a
wildcard.

### Mark equivalent breaks

Put fingerprints (from `--format json` or `wouldfail doctor --mutants`) in `equivalent`. See
[suppressing](suppressing.md#mark-a-break-as-equivalent).

### Tamper severities

`tamper.T01` to `tamper.T12` take `"error"`, `"warn"` or `"off"`. `tamper.excludePaths` skips test
paths the rules should not read (for repos that test test runners), and `tamper.allowSourceReads`
lists files tests may read as text without a `T11` finding. Every rule is listed in
[suppressing](suppressing.md#tamper-rules).

### The agent hook

| Key | Default | Meaning |
| --- | --- | --- |
| `hook.blockOn` | `"warn"` | lowest verdict that sends the agent back |
| `hook.maxRounds` | `1` | blocks per episode; above 3 is clamped to 3 (`WF-W101`) |
| `hook.maxMutants`, `hook.budget` | `25`, `120` | a smaller run for the agent loop |
| `hook.notifyPass` | `true` | tell the agent when the check passes |
| `hook.subagents` | `false` | also check when a subagent stops |

These are read from the default branch, like every other key in hook mode. See [agents](agents.md).

<!-- v0.1.0 README. Resolve every {{...}} placeholder per launch/checklist.md before release; plan/phase-9-docs-notes.md lists each one. -->
# wouldfail

[![npm](https://img.shields.io/npm/v/wouldfail)](https://www.npmjs.com/package/wouldfail) [![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![test strength](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/thatditsyboy/wouldfail/wouldfail-data/badge.json)](docs/reading-the-report.md#badge) {{BADGE:scorecard}}

**Find the changed lines no test would catch, and the tests a PR weakened, before you merge.**

A gate for the person reviewing agent-written pull requests. wouldfail makes small, deliberate breaks in the lines a PR changed, like turning `attempt > maxAttempts` into `attempt >= maxAttempts`, re-runs the tests that reach those lines, and shows every break no test noticed.

- **We broke the changed line and no test noticed:** each such line is listed with the original and the broken code. The same verdict also flags tests the PR weakened (a new `.skip`, a deleted assertion, a lowered threshold).
- **An agent can't waive it from inside the PR.** Policy comes from the base branch, and every suppression added in the PR is shown to the reviewer. Make `analyze` a required check and require review of workflow changes.
- **It never reports a pass it couldn't measure.** A flaky baseline or a missing runner gives NOT MEASURED, never a pass.
- **No write token near your tests.** In the Action, tests run in a read-only job; a separate job posts the comment.
- **We will publish how often its flags are wrong,** from a hand audit of our study by one rater, the author.

Free forever: no key, no paid tier. No telemetry, ever. No LLM: the same commit, seed, settings and wouldfail version plan the same breaks. MIT.

```sh
npx wouldfail --demo    # a bundled example; touches nothing in your repo
npx wouldfail           # on your own branch
```

![Terminal recording: an agent reports that all tests pass, wouldfail breaks the changed lines of a retry function and lists the breaks no test noticed, the agent adds assertions, and a re-run catches every break.](docs/assets/demo.gif)

Real output, not sped up. [Static screenshot](docs/assets/demo.png) · [Text transcript](docs/demo-transcript.md) · Reproduce it with `npx wouldfail --demo`.

One comment on the PR, a badge for your README, and a Claude Code hook that sends the agent back to fix its own tests. TypeScript and JavaScript (vitest, jest) and Python (pytest). No account, no network calls, no LLM.

## Try it

```sh
npx wouldfail --demo          # the bundled retry example
npx wouldfail                 # check your branch (committed and uncommitted changes)
npx wouldfail init --github   # write the PR workflow: observe mode, every action SHA-pinned
```

The demo (`npx wouldfail demo` works too) copies a small retry-with-backoff module and an agent-style change with thin tests to a private temp directory, checks the change, prints the report and deletes the copy. The output looks like this:

```text
$ npx wouldfail --demo
{{DEMO:header_line}}
{{DEMO:scope_line}}
{{DEMO:base_line}}

{{DEMO:verdict}}  test strength {{DEMO:caught}}/{{DEMO:scored}} ({{DEMO:pct}})
We made {{DEMO:scored}} small breaks in the code this PR changed. Tests caught {{DEMO:caught}}.

Not noticed: code was broken and every test still passed ({{DEMO:survived}})
  {{DEMO:survivor_row_1}}
  {{DEMO:survivor_row_2}}

{{DEMO:recap_line}}

Run it on your own repo: npx wouldfail (or wouldfail doctor first)
```

On your own branch, wouldfail compares against the merge base with your default branch, including uncommitted and untracked files, and uses the test runner you already have. `npx wouldfail doctor` shows what it would check without running anything, and `wouldfail main...HEAD` checks commits only. `--dry-run` lists the breaks it would make without running a test, `--format json|markdown|agent` picks the output, and `--output report.json` also writes the JSON report to a file. Every flag is in [docs/cli.md](docs/cli.md); [docs/getting-started.md](docs/getting-started.md) walks through a first run.

## Install

Every option below runs the same CLI, reads the same config and returns the same exit codes.

| You use | Run |
|---|---|
| The CLI | `npx wouldfail` · `pnpm dlx wouldfail` · `yarn dlx wouldfail` (`bunx wouldfail` should work, not tested in v0.1.0) |
| A pinned dev dependency | `npm i -D wouldfail`, then `npx --no wouldfail` |
| mise | `mise use npm:wouldfail@{{VERSION}}` (needs `node` in `[tools]`; should work, not tested in v0.1.0) |
| GitHub pull requests | `npx wouldfail init --github` (writes the workflow below) |
| A README badge | `npx wouldfail init --badge` (writes the badge workflow, prints the snippet) |
| Claude Code | `npx wouldfail init --agent claude`, or the plugin: `claude plugin marketplace add thatditsyboy/wouldfail`, then `claude plugin install wouldfail@wouldfail` |
| Codex CLI | `npx wouldfail init --agent codex` (writes the skill and the AGENTS.md block for Codex, not yet tested with Codex itself; a Codex hook is planned for v0.1.x) |
| Any agent that reads skills | `npx wouldfail init --agent skill`, or `npx skills add thatditsyboy/wouldfail` |
| Agents that read AGENTS.md | `npx wouldfail init --agent agents-md` |
| Git hooks | lefthook or husky `pre-push`: `npx --no wouldfail` |
| Any other CI | `npx --no -- wouldfail --format json`, and read the [exit codes](docs/exit-codes.md) |

Requires Node 22.18 or newer and git 2.30 or newer, on macOS or Linux (Windows through WSL should work, but is not tested in v0.1.0). JS projects need vitest 3+ or jest 29+ installed in `node_modules`, so Yarn Plug'n'Play is not supported in v0.1.0: use `nodeLinker: node-modules` in .yarnrc.yml (pnpm: `nodeLinker: pnp` works, but not with `symlink: false`). Python projects need Python 3.10+ with pytest 7.4+. Any other runner works through `--cmd`, with less precise test selection. `init --dry-run` shows what `init` would write, and `--no-install` keeps it off the network.

### GitHub Action

`init --github` writes this file with real SHAs and prints the CODEOWNERS line it needs.

<details><summary>.github/workflows/wouldfail.yml</summary>

```yaml
name: wouldfail
on:
  pull_request:
    types: [opened, synchronize, reopened]
permissions: {}
concurrency:
  group: wouldfail-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  analyze:
    name: analyze
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    permissions:
      contents: read # read the repository; this job runs PR code, so it never holds a write scope
    outputs:
      # The nonce in the results.json this run wrote; the next job uses no other results.json.
      run-nonce: ${{ steps.wf.outputs.run-nonce || steps.precheck.outputs.run-nonce }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      # Before any install step: checks install-time and CI surfaces with git only (R-PM3).
      - id: precheck
        uses: thatditsyboy/wouldfail-action@{{SHA:action}} # v{{VERSION}}
        with:
          mode: precheck
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
      - run: npm ci
      - id: wf
        uses: thatditsyboy/wouldfail-action@{{SHA:action}} # v{{VERSION}}
        with:
          mode: analyze
      - if: always()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: wouldfail-results
          path: ${{ runner.temp }}/wouldfail/results.json
          retention-days: 3
  report:
    name: report
    needs: analyze
    if: always() && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      actions: read # read the analyze job's conclusion (R-PM8)
      pull-requests: write # post or update the sticky comment
    steps:
      # No checkout: this job never runs repository code.
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        continue-on-error: true
        with:
          name: wouldfail-results
          path: ${{ runner.temp }}/wouldfail
      - uses: thatditsyboy/wouldfail-action@{{SHA:action}} # v{{VERSION}}
        with:
          mode: report
          github-token: ${{ github.token }}
          run-nonce: ${{ needs.analyze.outputs.run-nonce }}
```

</details>

It starts in **observe mode**: it comments, annotates and writes the job summary, but the score never fails the check until you set `"mode": "gate"` in `wouldfail.config.json` on the default branch. The `precheck` step is the exception: a tamper error it finds before install (a new lifecycle script, an `.npmrc`, a workflow edit to the test job) fails the job in either mode.

Tests run only in `analyze`, which has no write token. The comment is posted by a separate job that never runs code from the PR, and it never uses `pull_request_target`. Fork PRs get the job summary and line annotations, not a comment. Make **wouldfail / analyze** the required check, and require code-owner review for `.github/workflows/`, because a pull request controls its own copy of the workflow. Inputs, outputs and the security model: [docs/github-action.md](docs/github-action.md).

### Agents

The Claude Code hook runs when the agent tries to finish. If the check fails or warns, the hook sends the agent back **once** with the lines no test checks and the rule "strengthen the tests, don't change the source to pass". Then it lets the session end, whatever happens. It never traps a session, always exits 0, and runs your project's pinned local install, never a download, so `init --agent` adds wouldfail as an exact devDependency first. Codex gets the skill and the AGENTS.md block in v0.1.0; its hook is planned for v0.1.x. The skill and the AGENTS.md block ask the agent to run `npx --no -- wouldfail --format agent` before it says it's done; they are instructions, so an agent can ignore them. Only hooks enforce. Setup and behaviour: [docs/agents.md](docs/agents.md).

## How it decides

**1. Break the changed lines.** wouldfail parses each changed file (Babel for TS/JS, Python's own `ast`) and makes small, deterministic changes on changed lines only, from nine classes: boundaries (`>` to `>=`), equality, negation, logic (`&&` to `||`, `??` to `&&`), return values, arithmetic, integer constants, booleans and deleted statements. It skips logging, string contents, type-only code and config files. Under the per-run cap, each changed line gets one break before any line gets a second. The same commit, seed, settings and wouldfail version plan the same breaks; see [what can still change a result](docs/how-it-works.md#determinism-and-cleanup).

**2. Run the tests that reach each break.** A first pass records which tests execute which lines. Each break then runs in an isolated copy of your repo with those tests. wouldfail never writes to your working tree, and in your `.git` only to `.git/wouldfail/` (the last report). The tests it runs can still change your installed dependencies, as in any test run ([known limits](#known-limits)).

**3. Read the result.** Each break ends as one of:

| Status | Meaning | Counts toward the score |
|---|---|---|
| caught | at least one test failed, or the run hung (confirmed by a second run) | yes, as caught |
| survived | every test that ran still passed | yes, as not caught |
| no test runs this line | no test reaches the line at all | yes, as not caught |
| likely equivalent | the change can't alter behaviour (some clamp patterns, identical Python bytecode) | no, always shown |
| ignored / invalid / not run | suppressed with a reason, didn't load, or out of time budget | no, always counted |

Test strength is caught over scored, shown as a fraction first, then a percentage rounded down. Defaults are `"warnBelow": 80`, `"failBelow": 60` and `"minMutants": 5`, and any changed file where nothing was caught is at least a warn, so strong files can't hide a hollow one.

**4. Check the tests themselves.** The same run reads the test and config diff for weakening:

| Rule | Finds | Default |
|---|---|---|
| T01 | `.skip`, `.only`, `xfail`, a new `skipIf(CI)` and friends | error |
| T02 | assertions removed | error |
| T03 | an assertion weakened (`toBe(3)` to `toBeDefined()`) | warn |
| T04 | a new test with no assertion | warn |
| T05 | a tautology (`expect(x).toBe(x)`), in new or existing tests | error |
| T06 | a snapshot-only test, or a snapshot rewritten next to the source it covers | warn |
| T07 | the module under test mocked | warn |
| T08 | gates loosened: thresholds, ignore patterns, `\|\| true` on the test step, install-time scripts | error |
| T09 | suppression comments added; the lines behind them are broken anyway | error, or warn with a reason |
| T10 | tests deleted while their code stayed | warn |
| T11 | tests that read source text or code objects | error |
| T12 | code that detects the check | error |

**5. Give one verdict.** The verdict is the worst of the score, the tamper findings and the per-file floor. Any `error` finding fails the run, even with every break caught.

**If it can't measure, it never passes.** A red or flaky baseline, a missing runner, an exhausted budget, or a change that makes a source file unreadable all end as `NOT MEASURED` with the reason, the error code and the fix. The CLI exits 3. In gate mode a cause the change created fails the check; an environment problem the change did not cause can leave the check green, and the comment says NOT MEASURED. Before trusting any result, wouldfail runs the baseline twice, mixes no-op "canary" breaks into the queue that must survive, proves each surviving break was actually loaded, and re-runs suspicious kills on their own. Full pipeline: [docs/how-it-works.md](docs/how-it-works.md). Every error code: [docs/troubleshooting.md](docs/troubleshooting.md).

## Reading the PR comment

The comment leads with the verdict word, then the score as a fraction, then one sentence: "We made N small breaks in the code this PR changed. Tests caught M." Tamper findings come first, then one row per line that no test noticed, with the original and the broken code, so a reviewer can quote a row. The visible part stays short; the rest sits in a collapsed block. The same comment is edited on every push. Locally, `--format markdown` previews it. See [docs/reading-the-report.md](docs/reading-the-report.md).

The badge shows the share of breaks caught in the code changed by the last 20 pushes to your default branch. It is not a score for the whole repo and it is not coverage. With too little data it shows `n/a`.

## When it's wrong

Some surviving breaks can't change behaviour at all. Two ways to tell wouldfail, both visible to reviewers:

1. **One line:** `// wouldfail-ignore-next-line: logging-only side effect` (or `#` in Python). A reason is required; without one it doesn't suppress and is reported as an error. Every added suppression shows up as a T09 finding.
2. **By fingerprint:** copy the fingerprint from `--format json` or `wouldfail doctor --mutants` into `"equivalent"` in `wouldfail.config.json` or `[tool.wouldfail]`. In the Action and the hook, policy is always read from the base branch, so a PR can't loosen its own check.

No suppression or config change written inside the PR can switch the gate off silently. Please [report false positives](https://github.com/thatditsyboy/wouldfail/issues/new/choose): they are how the noise rate goes down. More in [docs/suppressing.md](docs/suppressing.md).

## Privacy and safety

- No network calls from the CLI (the one exception is `init` installing the package when you ask it to). No telemetry, no accounts, no model calls.
- Your code and test output never leave your machine or your CI runner.
- Your tests get an allowlisted environment. Anything else must be named in `env.pass`, and known token names are refused even then.
- No absolute paths in any report, comment or agent message.
- Zero runtime dependencies.

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## Verify this release

Each release is built twice and published only if both builds are byte-identical. The npm package, the Action bundle and an SBOM are attested, the GitHub release is immutable, the package reaches npm through trusted publishing with provenance, and neither repository holds a long-lived publishing token. To check what you installed:

```sh
npm audit signatures                                                   # registry signatures and provenance
gh release verify v{{VERSION}} --repo thatditsyboy/wouldfail              # the release is immutable
gh attestation verify wouldfail-{{VERSION}}.tgz --repo thatditsyboy/wouldfail   # built by our release workflow
```

[docs/security.md](docs/security.md) covers the rest: rebuilding the package and the Action yourself and comparing hashes, the Action's pinned commit, the OpenSSF Scorecard, the OpenTimestamps proof for the benchmark pins (`ots verify bench/PINS.sha256.ots`), and a dated comparison of how similar tools handle tokens, pinning and where pull request tests run.

## Known limits

- **A test can be written to remember the right answers.** A test that saves correct outputs between runs somewhere wouldfail doesn't reset (such as a fixed path outside the repo, a daemon or the network) can get a full PASS with every canary passing, in the Action as well as locally. Review tests that write outside the repo.
- **Small breaks aren't real bugs.** A caught break shows a test can fail on that line, not that the tests are complete. A high score is evidence, not proof.
- **Your tests can change your installed dependencies.** The tests wouldfail runs can write to `node_modules` or the Python environment, as they could in a normal test run.
- **It is not a sandbox.** Your tests run with your permissions, in a copy of your repo. Run untrusted code only where you'd run its tests anyway.
- **Some survivors are equivalent.** A few breaks don't change behaviour. wouldfail labels the patterns it knows and shows the rest, and you mark others by fingerprint.
- **A slow suite makes it slow.** It runs the tests that reach each line, under a time budget, but the floor is your own test time. Unfinished breaks are reported as not run, never as caught.
- **The hook is best effort.** An agent with full shell access can work around a local hook (git refs, gitignored files, wouldfail's own state). The Action on the PR is the authoritative gate.
- **The Action is authoritative only if workflow changes need review.** A PR can edit its own workflow file. Require code-owner review for `.github/workflows/`; its outputs and annotations are advisory, and the required check is the `analyze` job itself.
- **TS breaks are not type-checked.** A break that wouldn't compile can show up as a survivor. Tell us when it happens.
- **Few languages.** TS/JS with vitest or jest, Python with pytest, or any runner through `--cmd`. No Go, Rust, JVM or native Windows yet.
- **Flaky or red suites can't be measured.** That's by design: a result on top of flaky tests would be noise.
- **Fork PRs get no comment** in v0.1, only the summary and annotations. `merge_group` isn't supported yet.

The full list, including what a test running as you can still reach, is in [SECURITY.md](SECURITY.md#known-limits).

## How it compares

wouldfail is not the first tool to break the code a diff changed, and it is not the deepest mutation tester. Pick the right one for your job:

| If you want | Use |
|---|---|
| A whole-project mutation score for JS/TS, with a mature engine and dashboard | [StrykerJS](https://stryker-mutator.io) |
| The same for Python | [mutmut](https://github.com/boxed/mutmut) or [cosmic-ray](https://github.com/sixty-north/cosmic-ray) |
| Diff-scoped mutation for Rust | [cargo-mutants `--in-diff`](https://mutants.rs/pr-diff.html) |
| JVM, with PR integration | [PIT](https://pitest.org) and [Arcmutate](https://www.arcmutate.com) |
| Diff-scoped mutation with a PR comment in eight languages, driving Stryker, mutmut, PIT, cargo-mutants and Gremlins | [Supercov](https://github.com/supercorp-ai/supercov-mutation-testing) |
| An agent stop-gate across many languages and harnesses, built on those engines | [mutagate](https://github.com/keyboardsamurai/mutagate) |
| A Stryker-based PR comment for vitest projects | [tautest](https://github.com/canblmz1/tautest) |
| Dependency-free diff mutation in four languages, plus MCP | [killdiff](https://github.com/flipcyde101/killdiff) |
| Static checks for test tampering only | [testguard](https://github.com/SiluPanda/testguard) |
| Patch coverage (did the changed lines run?) | Codecov or Coveralls. wouldfail asks a different question: would a test fail if the line were wrong? |

Rows checked on 2026-12-12. wouldfail is built for the person reviewing the PR: unnoticed breaks and weakened tests in one verdict an agent can't waive from inside the PR, NOT MEASURED instead of a pass when it can't measure, tests run without a write token, and a published count of how often its flags are wrong. It supports fewer languages and agent harnesses than several tools above, and we don't claim it is faster.

**Measured.** We will publish a benchmark against other tools, with the corpus, harness and raw logs, in [bench/](bench/).

<!-- Rows map to BT-1, BT-2+3, BT-5, BT-6+7, BT-8+9, BT-10, BT-14, BT-12+16. At T0 a cell is filled only if its BT rows passed PLAN §10.3 (a) to (f), with a link to bench/results/<date>/ in its row (PM-8). -->

| Area | Result |
|---|---|
| Weak lines flagged | not yet measured |
| False flags and equivalent breaks | not yet measured |
| Test tampering | not yet measured |
| Verdicts on the benchmark PRs | not yet measured |
| Time per PR | not yet measured |
| A real PR (`unjs/defu#111`) | not yet measured |
| Interrupting a run | not yet measured |
| Agent hook overhead and feedback size | not yet measured |

Any row we haven't measured under that protocol says "not yet measured". If you maintain one of these tools and your row is wrong, please open a PR.

## Related tools and credits

wouldfail borrows ideas and owes credit to: [StrykerJS](https://stryker-mutator.io) for operator names and mutant statuses; [cargo-mutants](https://mutants.rs/pr-diff.html) for diff-scoped mutation as prior art; [honest-tests](https://github.com/moelsaka01/honest-tests) for bytecode-equivalence filtering; [tejgokani/bitecheck](https://github.com/tejgokani/bitecheck) for the constant-boundary operator; [testguard](https://github.com/SiluPanda/testguard) for rename-aware tamper precision; [mutagate](https://github.com/keyboardsamurai/mutagate) for human-only waivers; the Trail of Bits post [Mutation testing for the agentic era](https://blog.trailofbits.com/2026/04/01/mutation-testing-for-the-agentic-era/); and the papers on weak oracles in agent test patches ([arXiv 2606.18168](https://arxiv.org/abs/2606.18168)) and on unfaithful agent reports ([arXiv 2611.25760](https://arxiv.org/abs/2611.25760)).

## The study

We're using wouldfail to study merged agent-written pull requests against unmarked ones (no agent marker) from the same repos. It is a pilot-scale study, planned at 70 agent-written and 30 unmarked PRs, each control matched to an agent PR in the same repository. A dated amendment on 2026-12-22 cut it from the 150 plus 60 in the original plan to fit the machine time we have. We say unmarked, not human, because some may be agent-written with attribution turned off. The rules were pre-registered and timestamped on 2026-12-18, before any run: the [text](plan/study/preregistration-2026-12-18.md) and its [OpenTimestamps proof](plan/study/preregistration-2026-12-18.md.ots) are in this repo. Results will be published by Feb 28, 2027, whatever they show. We aim for Jan 19.

## What's next

wouldfail is new, and this list changes with your feedback. Targets are months we're aiming for, not promises. If something slips, this section says so.

**Next (target: {{FAST_FOLLOW_TARGET}}, planned for v0.1.x)**
- A human override label, honoured only when an account with write access that is not a bot applies it, and `wouldfail waive` to turn a false positive into a config change for a person to commit
- SARIF output for GitHub code scanning
- pre-commit hooks, including a fast tamper-only mode for commit time
- JUnit XML, so GitLab, CircleCI, Jenkins and Azure DevOps can show results
- Hooks for Codex CLI and GitHub Copilot (CLI and cloud agent), then Gemini CLI, Grok Build and OpenCode
- `uvx wouldfail` and `pipx run wouldfail`, so Python projects don't need Node
- Homebrew and single-file binaries

**After that (target: {{V02_TARGET}}, planned for v0.2)**
- An MCP server
- A VS Code and Open VSX extension
- Hooks for Pi

**Not planned, ever:** a paid tier or licence key, telemetry, LLM-generated mutants, a hosted dashboard, or accounts.

**Follow along:** click **Watch → Custom → Releases** to get one notification per release. To vote on the order, add a 👍 to the [roadmap issues](https://github.com/thatditsyboy/wouldfail/issues?q=is%3Aissue+is%3Aopen+label%3Aroadmap+sort%3Areactions-%2B1-desc). Subscribe to an issue to hear when it ships.

## Docs

Start with [Getting started](docs/getting-started.md), [Configuring](docs/configuring.md) and [Reading the report](docs/reading-the-report.md). Then: [GitHub Action](docs/github-action.md) · [Agents](docs/agents.md) · [How it works](docs/how-it-works.md) · [Suppressing](docs/suppressing.md) · [Troubleshooting](docs/troubleshooting.md) · [Security and verifying a release](docs/security.md) · [FAQ](docs/faq.md) · [Compatibility](docs/compat.md). Reference: [CLI](docs/cli.md) · [Config](docs/config.md) · [Errors](docs/errors.md) · [Exit codes](docs/exit-codes.md) · [Operators](docs/operators.md).

## Contributing, security, license

Contributions are welcome, and the [good first issues](https://github.com/thatditsyboy/wouldfail/labels/good%20first%20issue) each point at a file and a fixture to copy. See [CONTRIBUTING.md](CONTRIBUTING.md). Questions go to [Discussions](https://github.com/thatditsyboy/wouldfail/discussions). For a bug, paste the block from `npx wouldfail doctor --issue`: it holds versions and counts, never paths, env values or code.

Report vulnerabilities privately through [GitHub security advisories](https://github.com/thatditsyboy/wouldfail/security/advisories/new); see [SECURITY.md](SECURITY.md).

MIT. Third-party licences for bundled code are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

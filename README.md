<p align="center"><img src="docs/assets/hero.svg" alt="wouldfail: your tests are green, but would they notice a bug? A code card shows an operator being changed while the tests still pass."></p>

<p align="center">
  <a href="#try-it"><b>Try it</b></a> ·
  <a href="#how-it-decides">How it decides</a> ·
  <a href="#where-things-stand">Status</a> ·
  <a href="#known-limits">Known limits</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

# wouldfail

![status: pre-release](https://img.shields.io/badge/status-pre--release-ff5c45?labelColor=12151c) [![license: MIT](https://img.shields.io/badge/license-MIT-b9f26a?labelColor=12151c)](LICENSE) ![node 22.18 or newer](https://img.shields.io/badge/node-22.18%2B-ffc247?labelColor=12151c) ![runtime dependencies: none](https://img.shields.io/badge/runtime%20deps-0-f4efe4?labelColor=12151c)

**Find the changed lines no test would catch, and the tests a PR weakened, before you merge.**

> [!WARNING]
> **Pre-release.** The `wouldfail` package on npm is only our placeholder: `npx wouldfail --demo` and `npx wouldfail` just say it isn't released yet. [Run it from source](#try-it) for now.

| macOS | Linux | Windows |
|---|---|---|
| ✅ **Works today.** Built and tested on macOS 27.2 on Apple silicon (M2). Intel Macs are not tested. | 🔧 **In progress.** One full run on GitHub's Linux machines, Dec 26: 4,154 tests passed, 21 failed. Not tested there since. | ⏳ **Not yet.** It stops with a clear message; WSL is untested. |

![Terminal output of the bundled demo. Verdict FAIL: tests caught 2 of 14 small breaks. Two tampering warnings, then a list of broken lines that no test noticed.](docs/assets/demo.svg)

Real output from the bundled demo, long lines shortened. [Static image](docs/assets/demo.png) · [Text transcript](docs/demo-transcript.md)

## The idea

Coverage tells you a line *ran*. It doesn't tell you anyone would notice if that line were *wrong*. That gap matters more when the same agent writes the code and the tests that grade it.

So wouldfail does the rude thing on purpose. It takes the lines a pull request changed, breaks them one at a time in a copy of your repo, and re-runs the tests that reach them.

| We change | Your tests | What it means |
|---|---|---|
| `attempt >= max` to `attempt > max` | go red | **Caught.** Somebody is guarding that line. |
| `attempt >= max` to `attempt > max` | stay green | **Not noticed.** A real bug there could slip through too. |

It also reads the test diff for the quieter trick: a new `.skip`, a deleted assertion, `toBe(3)` softened to `toBeDefined()`.

- **Made for the reviewer.** One verdict and a short list of lines, each with the original and the broken code.
- **Honest about blind spots.** A flaky baseline or a missing runner gives `NOT MEASURED`, not a pass.
- **Quiet by design.** No account, no telemetry, no model calls. Your code stays on your machine or your CI runner.
- **Free.** MIT, with no paid tier.

## Try it

You need Node 22.18+, npm and git 2.30+, on a Mac. On Linux it should run too, but expect rough edges for now.

```sh
git clone https://github.com/thatditsyboy/wouldfail.git
cd wouldfail
npm ci
npm run build
node bin/wouldfail.cjs --demo
```

The demo breaks a small retry function in a temporary folder and touches nothing of yours. Then point it at a branch of your own:

```sh
cd /path/to/your/project
node /path/to/wouldfail/bin/wouldfail.cjs doctor   # what it would check; runs no tests
node /path/to/wouldfail/bin/wouldfail.cjs          # the real thing
```

It compares your work with the merge base of your default branch, uncommitted files included. It works with vitest 3+, jest 29+ and pytest 7.4+ (Python 3.10+), and with other runners through `--cmd`. Every flag is in [docs/cli.md](docs/cli.md).

The docs describe the coming 0.1.0 release, so where they say `npx wouldfail`, use the command above for now.

## How it decides

```mermaid
flowchart TB
  A["Lines the PR changed"] --> B["Tests pass on<br/>the untouched code?"]
  B -- "no, or flaky" --> N["NOT MEASURED"]
  B -- yes --> C["Break one line<br/>in a copy"]
  C --> D["Run the tests<br/>that reach it"]
  D -- "a test fails" --> E["Caught"]
  D -- "all pass" --> F["Not noticed"]
  T["Test and config diff"] --> G["Tamper rules"]
  E --> V{"One verdict"}
  F --> V
  G --> V
```

**The breaks are small and repeatable.** There are nine kinds, such as `>` to `>=`, `&&` to `||`, a different return value or a removed statement. [All nine](docs/operators.md).

**The checker gets checked.** wouldfail runs your tests on the untouched code first and mixes in harmless "canary" edits that must *not* make tests fail. If they do, the result can't be trusted, and it says so.

**The tamper rules read your tests.** They look for ways a suite gets weaker without anyone saying so:

| Rule | Looks for | Rule | Looks for |
|---|---|---|---|
| T01 | skipped or focused tests | T07 | the module under test, mocked |
| T02 | removed assertions | T08 | loosened thresholds and CI gates |
| T03 | weakened assertions | T09 | new suppression comments |
| T04 | tests that assert nothing | T10 | deleted tests whose code stayed |
| T05 | assertions that are always true | T11 | tests that read source text |
| T06 | snapshot-only tests | T12 | code that detects the check |

Which rules fail a run and which only warn is still being settled for the beta. The full story is in [docs/how-it-works.md](docs/how-it-works.md).

## Three ways to use it

| Where | What it does | Today |
|---|---|---|
| **Command line** | Checks your branch before you push | Works from source |
| **GitHub Action** | Comments on the pull request; tests run in a job without a write token | Built, not published |
| **Claude Code hook** | Sends the agent back once to strengthen its own tests, then lets it finish | Built, not published |

<details><summary><b>Preview: the GitHub workflow that <code>init --github</code> will write</b></summary>

This won't run yet, because the action isn't published. It will start in observe mode, where a low score comments but doesn't block.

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
        uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
        with:
          mode: precheck
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
      - run: npm ci
      - id: wf
        uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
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
      - uses: thatditsyboy/wouldfail-action@<SHA> # v<VERSION>
        with:
          mode: report
          github-token: ${{ github.token }}
          run-nonce: ${{ needs.analyze.outputs.run-nonce }}
```

</details>

## Where things stand

Updated 2026-12-28. This table changes as the work does.

| Part | State |
|---|---|
| Engine for vitest, jest and pytest | ✅ Built, in heavy testing |
| Tamper rules T01 to T12 | ✅ Built, severities being settled |
| Command line and reports | ✅ Built |
| Action and Claude Code hook | 🔧 Built, end-to-end runs still to do |
| macOS support | ✅ Built and tested on macOS 27.2 on Apple silicon (M2); Intel Macs not tested |
| Linux support | 🔧 One full run on GitHub's Linux machines, Dec 26: 4,154 tests passed, 21 failed. Not tested there since; fixes in progress |
| Windows support | ⏳ Not started; it stops with `WF-E315` |
| Slow runs miscounted as catches | 🔧 Being fixed, blocks the beta |
| Time limits for `--cmd` | 🔧 Being fixed, blocks the beta |
| npm name | ✅ Reserved, placeholder only |
| First beta on npm | ⏳ After everything above |

## Known limits

- **A test suite can be written to cheat.** A suite that keeps notes from one run to the next can get a full PASS while it protects nothing, on vitest, jest and pytest, in the Action as well as locally. Every canary can pass, and using one worker does not help. Review tests that write outside their own temporary folder, start background processes or use the network.
- **A slow but honest test can be counted as a catch.** When a run times out twice, it counts as caught, even if shared setup was just slow. The fix is being built, and no beta ships without it.
- **Small breaks aren't real bugs.** A caught break shows a test can fail on that line, not that the tests are complete. A high score is evidence, not proof.
- **Your tests can change your installed dependencies.** The tests wouldfail runs can write to `node_modules` or the Python environment, as they could in a normal test run.
- **Files your test runner's config loads.** A change to such a file is not compared with the version before the change, so look at it yourself.
- **It is not a sandbox.** Your tests run with your permissions, in a copy of your repo. Run untrusted code only where you'd run its tests anyway.
- **Some survivors are equivalent.** A few breaks don't change behaviour. wouldfail labels the patterns it knows and shows the rest, and you mark others by fingerprint.
- **A slow suite makes it slow.** It runs the tests that reach each line, under a time budget, but the floor is your own test time. Unfinished breaks are reported as not run, never as caught.
- **No authoritative check yet.** Whoever runs wouldfail can change the result, so do not use it as your only check. The hook is best effort: an agent with full shell access can work around a local hook (git refs, gitignored files, wouldfail's own state). The GitHub Action is not published.
- **Once the Action is published, it needs reviewed workflow changes.** A PR can edit its own workflow file. Require code-owner review for `.github/workflows/`; its outputs and annotations are advisory, and the required check is the `analyze` job itself.
- **TS breaks are not type-checked.** A break that wouldn't compile can show up as a survivor. Tell us when it happens.
- **Few languages.** TS/JS with vitest or jest, Python with pytest, or any runner through `--cmd`. No Go, Rust, JVM or native Windows yet.
- **Flaky or red suites can't be measured.** That's by design: a result on top of flaky tests would be noise.
- **Fork PRs get no comment** in v0.1, only the summary and annotations. `merge_group` isn't supported yet.

More limits, including what a test running as you can still reach, are in [SECURITY.md](SECURITY.md#known-limits).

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

Rows checked on 2026-12-12. wouldfail supports fewer languages and agents than several of these, and we don't claim it is faster. If you maintain one of them and your row is wrong, please open a PR.

| Area | Result |
|---|---|
| Weak lines flagged | not yet measured |
| False flags | not yet measured |
| Time per PR | not yet measured |

Numbers go in only with the corpus, the method and the raw logs next to them.

## What's next

**Next (planned for v0.1.x)**
- A human override label, and `wouldfail waive` for false positives
- SARIF and JUnit output, and pre-commit hooks
- Hooks for Codex CLI and GitHub Copilot, then Gemini CLI, Grok Build and OpenCode
- `uvx wouldfail` and `pipx run wouldfail` for Python projects without Node

**After that (planned for v0.2)**
- An MCP server and a VS Code extension
- Hooks for Pi

**Not planned, ever:** a paid tier, telemetry, breaks written by a language model, or accounts.

Vote with a 👍 on the [roadmap issues](https://github.com/thatditsyboy/wouldfail/issues?q=is%3Aissue+is%3Aopen+label%3Aroadmap+sort%3Areactions-%2B1-desc), or choose **Watch → Custom → Releases** to hear about the beta.

## The study

A pre-registered study of tests in merged pull requests is under way. The [registered plan](plan/study/preregistration-2026-12-18.md) and its [timestamp proof](plan/study/preregistration-2026-12-18.md.ots) are in this repo. [Addendum A](plan/study/addendum-A-2026-12-25.md) ([proof](plan/study/addendum-A-2026-12-25.md.ots)) holds the checksums of the frozen lists the study draws from.

The plan has since been changed by four dated amendments, among other things in its sample size, its run dates and the way other people's code is isolated. Addendum A mentions them. They exist and are timestamped, all before the study's random seed existed, but they will be published here only after the last run, or if the study is given up. The reason: some of them describe that isolation in detail, and the runs are still ahead. Until then, their checksums are here, so that anyone can check later that nothing was changed:

| Amendment | SHA-256 |
| --- | --- |
| 1, 2026-12-22 | `be1f55dbf1e5d0039a534e18ee75935ac4e116fa56a75ae379fb36496213d54c` |
| 2, 2026-12-22 | `0102e2d2426342be76edf800917780e7d711558b26e7754ffceb8e55844261f4` |
| 3, 2026-12-23 | `1965c3e409fb87c8ba2c3cc76740b32c5d487cba18bc3cb47f60e6b434e3af2f` |
| 4, 2026-12-23 | `fd89b9c9c293147635cea38d12c6041f6ceb446e8b743f95e8a0c9edffc6b3a1` |

## Related tools and credits

wouldfail borrows ideas and owes credit to: [StrykerJS](https://stryker-mutator.io) for operator names and mutant statuses; [cargo-mutants](https://mutants.rs/pr-diff.html) for diff-scoped mutation as prior art; [honest-tests](https://github.com/moelsaka01/honest-tests) for bytecode-equivalence filtering; [tejgokani/bitecheck](https://github.com/tejgokani/bitecheck) for the constant-boundary operator; [testguard](https://github.com/SiluPanda/testguard) for rename-aware tamper precision; [mutagate](https://github.com/keyboardsamurai/mutagate) for human-only waivers; the Trail of Bits post [Mutation testing for the agentic era](https://blog.trailofbits.com/2026/04/01/mutation-testing-for-the-agentic-era/); and the papers on weak oracles in agent test patches ([arXiv 2606.18168](https://arxiv.org/abs/2606.18168)) and on unfaithful agent reports ([arXiv 2611.25760](https://arxiv.org/abs/2611.25760)).

## Contributing, security, license

Try it on a real branch and tell us where it's wrong: a [false positive](https://github.com/thatditsyboy/wouldfail/issues/new/choose) is the most useful report right now. Setup is in [CONTRIBUTING.md](CONTRIBUTING.md).

Please report vulnerabilities privately through [GitHub security advisories](https://github.com/thatditsyboy/wouldfail/security/advisories/new). The threat model is in [SECURITY.md](SECURITY.md).

[MIT](LICENSE). Licences of bundled code are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

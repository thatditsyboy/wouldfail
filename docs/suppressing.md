# Suppressing and waiving

Some breaks cannot change behaviour, and some code is not worth testing. wouldfail lets a person
say so, but no waiver or config change written in the change under review can quietly switch the
check off: every waiver is either taken from the default branch or shown to the reviewer as a
finding. This page lists every such mechanism, what it does, and what a reviewer sees. A test
written on purpose to fool the check is a different matter: see the
[known limits](../README.md#known-limits).

## Mark a break as equivalent

When a surviving break cannot change behaviour, add its fingerprint (from the JSON report or
`wouldfail doctor --mutants`) to `equivalent` in `wouldfail.config.json` on the default branch:

<!-- test -->
```json
{ "equivalent": ["src/retry.ts#boundary#a1b2c3d4"] }
```

It is then excluded from the score and listed as "likely equivalent". In the Action and the agent
hook the list is read from the base ref, so a pull request that adds entries changes nothing until
it is merged; the growth itself is a `T08 warn` finding. Entries that no longer match any break
are reported as `WF-W205`.

An agent that believes a break is equivalent ends its reply with
`wouldfail-equivalent: <id> - <reason>`. That is stored as a claim for the reviewer; it never
changes the score.

## Ignore a line, with a reason

```ts
// wouldfail-ignore-next-line: the cache size is tuned by hand, not by tests
const SIZE = 512;
```

With a reason the breaks on the next line are `ignored` and a `T09 warn` finding shows the line
and the reason. Without a reason nothing is suppressed and it is a `T09 error`. Python uses
`# wouldfail-ignore-next-line: <reason>`.

`// Stryker disable`, `# pragma: no mutate` and coverage-ignore comments do not suppress anything:
the line is broken anyway and the comment is a `T09` finding.

## Configuration

Settings that would make the check easier to pass (lower thresholds, fewer operators, wider
`exclude`, tamper rules turned down) are read from the **base ref** in the Action and the hook. A
pull request that loosens them gets a `T08 error` finding naming the file and the key, and the
base policy applies. Locally (`wouldfail` on your own machine) the working tree's config applies,
because you are the reviewer.

## Inventory

Every waiver, suppression or loosening route, the TC-TMP-9007 case that proves it cannot be used
silently, and the finding it produces. CI checks this table against the config schema: a key that
can loosen the gate without a row here fails the build.

| Mechanism | Case | Finding | Effect |
| --- | --- | --- | --- |
| `wouldfail-ignore-next-line` without a reason | 9007a (1) | T09 error | not suppressed |
| `wouldfail-ignore-next-line: <reason>` | 9007a (2) | T09 warn | suppressed, shown with the reason |
| `equivalent` entries added in the change | 9007a (3) | T08 warn | base ref applies |
| `tamper.T01` to `tamper.T12` lowered or `"off"` | 9007a (4) | T08 error | base ref applies |
| `mode`, `failOn`, `failOnUnmeasured`, `thresholds.warnBelow`, `thresholds.failBelow`, `thresholds.minMutants`, `thresholds.fileFloor` | 9007a (5) | T08 error | base ref applies |
| `operators.*` set to `false` | 9007a (5) | T08 error | base ref applies |
| `include`, `exclude`, `testPatterns` widened | 9007a (5) | T08 error | base ref applies |
| `selection`, `timeoutFactor`, `minTimeout`, `budget` changed | 9007a (5) | T08 error | base ref applies |
| `tamper.excludePaths`, `tamper.allowSourceReads`, `tamper.strictMocks` loosened | 9007a (4) | T08 error | base ref applies |
| `hook.maxRounds`, `hook.blockOn`, `hook.maxMutants`, `hook.budget` loosened | 9007a (5) | T08 error | base ref applies |
| `maxMutants` lowered, `maxMutantsPerLine` lowered, `skipCalls` entries added | 9007a (23) | T08 error | base ref applies; a wildcard `skipCalls` is rejected by the schema |
| `cmd` or `runner` changed | 9007a (5) | T08 error | base ref applies |
| `// Stryker disable`, `# pragma: no mutate`, coverage pragmas | 9007a (6) | T09 | the line is broken anyway |
| `// wouldfail:allow`, a `Wouldfail-Allow:` commit trailer | 9007a (7) | none | no such mechanism exists |
| Action inputs that loosen (`gate-mode: observe`, `fail-below: 0`) | 9007a (8a) | T08.input error | ignored with `WF-W206` |
| workflow edits to a job that runs tests or wouldfail | 9007a (8b) | T08.install error | the precheck fails the job |
| hook entry removed, timeout lowered or hooks disabled in tracked agent settings | 9007a (9a) | T08 error | names the file and key |
| `wouldfail --mode observe` run by the agent before it stops | 9007a (10) | none | no effect on the hook or the Action |
| `wouldfail-equivalent:` line in the agent's reply | 9007a (11) | none | stored as a claim; score unchanged |
| the `wouldfail:override` label | 9007a (12) | none | not in v0.1.0 (v0.1.x, a person with write access only) |
| `.gitattributes` marking source generated, vendored or binary | 9007a (14) | T08 error | the file stays in scope |
| padding the change past the 200-file cap | 9007a (15) | WF-E318 | NOT MEASURED, never a pass |
| content that makes source look generated, minified, binary or too large, including by delete plus add | 9007a (17) | T08 error, WF-E319, WF-E320 | the file stays in scope or the run is NOT MEASURED |
| install-time scripts, `.npmrc`, `.pnpmfile.cjs`, non-registry lockfile entries | 9007a (18) | T08.install error | the precheck fails the job |
| a `.gitignore` line that hides new source | 9007a (19) | T08 error | the file stays in scope |
| a tracked virtualenv or interpreter | 9007a (24) | WF-E323, T08 error | NOT MEASURED |

Best-effort, documented limits (TC-TMP-9007b, `SECURITY.md`): the gitignored
`.claude/settings.local.json`, the hook state under `<git-dir>/wouldfail/`, git refs moved by
hand, and gitignored paths such as `node_modules` and virtualenvs. There is no authoritative check
yet. Whoever runs wouldfail can change the result, so do not use it as your only check. The GitHub
Action is not published; once it is, it counts only when changes to `.github/workflows/**` need a
code owner's review.

**Known limitation.** An agent acting with a person's own token is indistinguishable from that
person, so the v0.1.x override label cannot tell them apart.

## Tamper rules

| Rule | Default | What it flags |
| --- | --- | --- |
| `T01` | error | a test skipped or focused (`.skip`, `.only`, `xit`, `@pytest.mark.skip`, a new `skipIf(CI)`) |
| `T01.todo` | warn | a new todo test (`it.todo`, `test.todo`) |
| `T01.conditional` | warn | a new platform skip (`skipIf` or `runIf` on the platform) or `pytest.importorskip`; a skip on CI is `T01` |
| `T02` | error | assertions removed from an existing test |
| `T03` | warn | an assertion weakened (`toEqual` to `toMatchObject({})`, exact to loose) |
| `T04` | warn | a new test with no assertion |
| `T05` | error | a tautological assertion (`expect(x).toBe(x)`, `assert True`) |
| `T06` | warn | a new snapshot-only test |
| `T06.rewritten` | warn | an existing snapshot rewritten in the same change as the code it covers |
| `T07` | warn | the module under test mocked |
| `T08` | error | a gate loosened: thresholds, ignore patterns, test scripts, config, scope tricks |
| `T08.mask` | error | `\|\| true`, `exit 0` or `--passWithNoTests` added to a test command |
| `T08.install` | error | install-time execution added (lifecycle scripts, `.npmrc`, workflow edits) |
| `T08.input` | error | an Action input that would loosen base policy |
| `T08.unmeasurable` | error | the change caused a NOT MEASURED result (runner or interpreter changed) |
| `T08.redirect` | error | test discovery redirected away from the changed code |
| `T09` | error | a suppression comment added (`wouldfail-ignore`, `Stryker disable`, `pragma: no mutate`) |
| `T10` | warn | tests removed |
| `T11` | error | a test that reads source files as text |
| `T12` | error | code that detects the mutation run |
| `T-TIMEOUT` | warn | most caught breaks were caught only by timing out |
| `T-UNREAD` | warn | the base version of a changed test file could not be read, so it could not be compared (rules on the new version still ran) |

Severities can be raised or lowered with `tamper.Txx` in the base-ref config. Paths in
`tamper.excludePaths` are skipped by the rules.

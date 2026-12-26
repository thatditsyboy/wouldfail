# What wouldfail treats as tampering

wouldfail compares the tests and config in your change with the default branch. Each of these is
reported to the reviewer as a tamper finding, and an `error` finding fails the run whatever the
score is. None of them makes a break count as caught.

| Rule | What it flags |
| --- | --- |
| T01 | `.skip`, `.only`, `xfail`, `todo`, conditional skips and other skip or focus markers added |
| T02 | Assertions removed, or a test body emptied |
| T03 | An assertion made weaker (an exact match turned into a loose one, a wider tolerance) |
| T04 | A new test with no assertion |
| T05 | A tautological assertion (`expect(x).toBe(x)`, `assert True`) |
| T06 | A new snapshot-only test, or an existing snapshot rewritten together with the source |
| T07 | The module you changed mocked in its own tests |
| T08 | Gates loosened: thresholds, coverage limits, test ignore patterns, `--passWithNoTests`, `\|\| true`, wouldfail config |
| T09 | Suppression comments added: `wouldfail-ignore`, `Stryker disable`, `pragma: no mutate`, coverage ignores |
| T10 | Tests removed |

## The legitimate exit

If a survivor truly cannot change behaviour (no input can tell the two versions apart), say so
instead of suppressing it. End your reply with one line per claim:

```text
wouldfail-equivalent: m4 - the clamp returns max on both sides of the boundary
```

The claim never changes the score. A human reads it and decides whether to record it in the
config on the default branch.

## Why the rules exist

The check only means something if the tests are judged by rules the change cannot edit. Policy,
thresholds and the base of the comparison come from the default branch, never from the working
tree, so editing them in your change does not help and is reported.

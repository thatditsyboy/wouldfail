---
"wouldfail": minor
---

Static tamper checks: wouldfail now reads the test changes in a PR, for TypeScript, JavaScript and Python, and reports the ways a change can make tests pass without testing anything. It catches skipped or focused tests, deleted or weakened assertions, tautologies, mocks of the code under test, snapshots rewritten to match new output, tests that read the source text or behave differently under a mutant, and suppression comments. It also flags edits that loosen the gate itself: coverage and runner settings, CI steps, hook entries, install-time scripts, `.gitattributes` and `.gitignore` tricks, setup-file redirects, and the wouldfail config. Tests that are renamed, moved or merged into a table are matched first, so a plain refactor is not reported. Nothing from the repository is run.

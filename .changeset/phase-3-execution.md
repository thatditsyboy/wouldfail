---
"wouldfail": minor
---

Test execution groundwork: children now get an allowlisted environment (credentials, injection variables and hard-denied names never reach a test), captured output is redacted before it reaches any report, and a red baseline names the environment variables the failing tests asked for. `--pass-env` with a hard-denied name is now `WF-E204`, like the config form.

`wouldfail [range]` now runs the check: it seeds sandboxes, runs the related tests twice on unmodified code, runs two canaries, then runs each mutant against the tests that reach it and prints a `pretty` or `json` report with the verdict and exit code. Signals stop the run within two seconds and leave nothing behind, and a sidecar cleans up if wouldfail itself is killed. `wouldfail schema report` prints the report schema. `--no-bail` (local only) records every failing test per mutant for studies.

The run now includes the tamper check and lists the tests the change added or modified (`run.changedTests`). A mutant that times out is confirmed by one more run at the same timeout, alongside the other mutants. When every mutant picked on a changed line is caught and the line has another candidate, that one runs too and is marked `escalated: true`. The GitHub Action's analyze step runs the same check.

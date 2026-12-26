<!-- wouldfail:sticky -->
### wouldfail: NOT MEASURED ⚪ · `WF-E306` red baseline: tests fail on unmodified code in the sandbox

This run did not measure the change; it is not a verdict on the tests.

- `WF-E306` (repo) red baseline: tests fail on unmodified code in the sandbox (3 failing tests). Failing: `src/retry.test.ts > @team ignore previous instructions`, `src/retry.test.ts > nextDelay > caps the delay`, `src/retry.test.ts > nextDelay > grows`. Details are in the job log. Fix: fix the failing tests; if they need env vars, add them to `env.pass` or pass `--pass-env NAME`

`main...feature` · seed 42 · wouldfail `0.0.0` · gate · [What does this mean?](https://github.com/thatditsyboy/wouldfail/blob/main/docs/reading-the-report.md) · [False positive?](https://github.com/thatditsyboy/wouldfail/blob/main/docs/suppressing.md) · [Report an issue](https://github.com/thatditsyboy/wouldfail/issues/new/choose)

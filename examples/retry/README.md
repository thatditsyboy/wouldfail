# retry example

The bundled demo for `wouldfail demo` (`npx wouldfail --demo`, FR-90, R26). It is a small
retry-with-backoff module, `nextDelay(attempt, { baseMs, maxMs, maxAttempts })`, tested with
`node:test` and run through Node's built-in type stripping, so it needs no install and no network.

- `base/` is the code before the change: one function, one real test, and a
  `wouldfail.config.json` that runs the tests with `node --test` through the `cmd` setting, so the
  demo needs no test runner installed.
- `change/` is an agent-style change on top of it: a cap, a retry limit, `shouldRetry` and
  `totalWait`, with tests that run the code but barely check it, and one test with no assertion.

The demo copies this directory to a fresh temporary directory outside any `node_modules` (Node
refuses to strip types there), commits `base/`, lays `change/` over it as uncommitted work, runs
wouldfail on that change, prints the report, and removes the copy. Imports use explicit `.ts`
extensions and the code has no enums or namespaces, as type stripping requires.

The numbers in the README, the launch GIF and the skill come from the recorded demo output only
(D19, W-29); they are recorded once the `run` command lands.

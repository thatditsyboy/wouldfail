---
"wouldfail": minor
---

`wouldfail hook claude` and `wouldfail hook codex` now run the check when a coding agent stops: a change whose tests would not notice a broken line sends the agent back once (up to `hook.maxRounds`, at most 3) with the survivors and tamper findings, and a stop with no code change, or with the same tree as the last check, answers in a fraction of a second without loading the engine. The base and the policy come only from the default branch (remote-tracking first; a local fallback says trust is reduced), nothing on the hook's command line or in the environment can change them, and the hook always exits 0: invalid config, a missing runner or a crash allow the stop with a one-line notice, while problems the change caused (a red or flaky baseline, a killed check) block once. `wouldfail` and `wouldfail doctor` now say when a Stop hook that ran before was removed or cut short.

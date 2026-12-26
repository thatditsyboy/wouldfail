# Property and fuzz tests

fast-check properties (06 §1.2 level P; quality gate Q17): escaping, the diff parser, config and
artifact validation, the env filter. PRs run 100 iterations per property, nightly runs 10,000.
Keep imports on one line as `from "fast-check"` in `.ts` files: that is what OpenSSF Scorecard's
Fuzzing check matches.

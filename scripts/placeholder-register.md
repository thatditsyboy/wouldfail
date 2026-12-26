# README and docs placeholder register

`scripts/check-readme.mjs` reads the table below: every `{{...}}` in `README.md` and `docs/` must be
listed here, in backticks. `npm run check` fails on one that is not.

## Placeholder register

Every `{{...}}` in `README.md` and `docs/`. Rule for all: resolve or cut the sentence before the
text goes public; final check `grep -rnE '\{\{[A-Z]' README.md docs/` finds nothing.

| Placeholder | Where | Filled from | When |
| --- | --- | --- | --- |
| `{{DEMO:header_line}}`, `{{DEMO:scope_line}}`, `{{DEMO:base_line}}` | README "Try it" sample | the recorded `npx wouldfail --demo` output (`docs/demo-transcript.md`, D19, TC-DOCS-023/026) | after the demo runs end to end (Track L) |
| `{{DEMO:verdict}}`, `{{DEMO:caught}}`, `{{DEMO:scored}}`, `{{DEMO:pct}}` | README sample, verdict and "We made N" lines | same recording | same |
| `{{DEMO:survived}}`, `{{DEMO:survivor_row_1}}`, `{{DEMO:survivor_row_2}}`, `{{DEMO:recap_line}}` | README sample | same recording | same |
| `{{VERSION}}` | README: mise row; workflow block action comments (3); "Verify this release" commands (2) | `package.json` at the release commit | at release |
| `{{SHA:action}}` | README workflow block (3) | the released action SHA, filled by the release script (P9-D2, P7-12), never by hand | at release |
| `{{CLAIM:BT-1}}` | README "Measured", weak lines row | "not yet measured" at v0.1.0; at T0 the §10.3 sentence only if BT-1 passed (a) to (f), with a `bench/results/<date>/` link | v0.1.0 / T0 |
| `{{CLAIM:BT-2}}`, `{{CLAIM:BT-3}}` | false flags row | same rule | same |
| `{{CLAIM:BT-5}}` | tampering row | same rule | same |
| `{{CLAIM:BT-6}}`, `{{CLAIM:BT-7}}` | verdicts row | same rule | same |
| `{{CLAIM:BT-8}}`, `{{CLAIM:BT-9}}` | time per PR row | same rule, machine named | same |
| `{{CLAIM:BT-10}}` | `unjs/defu#111` row | same rule; comparative only if at or below the fastest competitor, else uncompared or dropped (G10) | same |
| `{{CLAIM:BT-14}}` | interrupting row | same rule; comparative only with 05b §3.5 rows re-run | same |
| `{{CLAIM:BT-12}}`, `{{CLAIM:BT-16}}` | hook overhead row | same rule | same |
| `{{CLAIM:BT-n}}` (literal) | HTML comment above the claims table | delete the comment | at release (question 14) |
| `{{LINK:prereg}}` | README "The study" | the public, third-party-timestamped pre-registration URL (O10, TC-DOCS-020) | when published (target Dec 20) |
| `{{T0_DATE}}` | README "The study" | PLAN §6.2: Tue 2027-01-12, or 2027-01-19 if the slip fires (STATUS says it has) | M1/M2 checkpoints |
| `{{FAST_FOLLOW_TARGET}}` | README "What's next" | PLAN §2.3, month only (about February 2027) | T-7 |
| `{{V02_TARGET}}` | README "What's next" | PLAN §2.4, month only | T-7 |
| `{{EVAL:claude-code}}` | `docs/agents.md` harness table (the Codex row was removed by OD-3) | `eval/harness/*.json`: session count, harness version, date (FR-112, TC-DOCS-013) | Phase 8 evidence / RC |
| `{{BADGE:scorecard}}` | README badge row; `docs/security.md` "Scorecard" | the OpenSSF Scorecard badge markdown for `thatditsyboy/wouldfail` (`https://api.scorecard.dev/projects/github.com/thatditsyboy/wouldfail/badge`), once the repository is public and Scorecard has run on it (R7) | T-7 |
| `{{SECCMP:*}}` (each `{{SECCMP:<tool>:<date\|token\|pinning\|where\|provenance>}}`) | `docs/security.md` security comparison table, one row per competitor | that tool's current docs and workflow templates, read on the date put in its `date` cell; a cell that cannot be checked becomes "not documented", and a row nobody checked is deleted (DX-6) | before the table goes public (T-7) |
| `{{SECURITY:t12-state}}` | SECURITY.md, the notes limit | the security principal's sentence for the shipped build: the `T12.state` version that matches what the RC build is shown to name on vitest, jest and pytest, or no sentence if the rule does not ship | RC build |

Not placeholders but still to supply: `docs/assets/demo.gif`, `docs/assets/demo.png`,
`docs/demo-transcript.md` (question 3).

At T0 the README "The study" paragraph is replaced by one result sentence plus its `study/` link,
and every percentage or duration added to prose must link `study/` or `bench/` in the same
paragraph (FR-100).

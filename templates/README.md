# Workflow templates

Templates A (pull request, `wouldfail.yml`) and C (badge, `wouldfail-badge.yml`) from PLAN §4.4,
emitted by `wouldfail init --github` and `--badge`. Template B (fork comments) does not ship in
v0.1.0 (OQ-11).

Placeholders, filled by `init`:

| Placeholder | Filled with |
| --- | --- |
| `thatditsyboy/wouldfail-action@<SHA> # v<VERSION>` | the action release commit and version this build pins (REL-12) |
| `<DEFAULT_BRANCH>` | the repository's real default branch (M-20) |

Third-party actions are pinned to full commit SHAs and listed in the same style as
`.github/workflows/`. `npm run check:actions` lints both templates (SHA pins, `permissions: {}`,
per-job write scopes); `test/unit/action/templates.test.ts` checks the R-PM3 precheck order, the
analyze job's read-only permissions and the rest of SEC-01..04.

# Docs

> [!NOTE]
> This page describes the 0.1.0 release, which isn't out yet. Until then, [run wouldfail from source](../README.md#try-it) since the `wouldfail` package on npm is only a placeholder.

| Doc | Status |
| --- | --- |
| [getting-started.md](getting-started.md) | From nothing to a first result, then the next step |
| [configuring.md](configuring.md) | Where config is read from, and the settings people change most |
| [reading-the-report.md](reading-the-report.md) | What every part of the report means |
| [suppressing.md](suppressing.md) | Equivalent breaks, ignores, the bypass inventory and the tamper rules |
| [agents.md](agents.md) | Agent setup (Claude Code hook and plugin, Skill, AGENTS.md; Codex through the Skill and AGENTS.md), how the hook decides, and the message the agent reads |
| [how-it-works.md](how-it-works.md) | One run, how the verdict is decided, canaries and the other integrity checks |
| [troubleshooting.md](troubleshooting.md) | Every error and warning code: usual causes and what to try |
| [security.md](security.md) | Verifying a release (npm provenance, attestations, rebuilding it yourself, Scorecard, timestamped bench pins) and a dated security comparison |
| [faq.md](faq.md) | Common questions |
| [compat.md](compat.md) | The public surface and how it may change |
| [operators.md](operators.md) | Generated from `src/core/mutant-types.ts` |
| [cli.md](cli.md) | Generated from the CLI flag table and the config schema (`--help` text) |
| [config.md](config.md) | Generated from `src/config/schema.ts` |
| [errors.md](errors.md) | Generated from `src/core/errors.ts` |
| [exit-codes.md](exit-codes.md) | Generated from `src/core/errors.ts` |
| [logging.md](logging.md) | Generated from `src/core/log.ts` |
| [github-action.md](github-action.md) | The GitHub Action: modes, inputs, outputs, security model, badge |
| [agents/sources.md](agents/sources.md) | Docs and validator versions the agent integrations were checked against |

Generated files carry a header and are drift-checked in CI by `npm run check:generated`
(quality gate Q12). Regenerate with `npm run generate`. The hand-written guides are checked by
`test/contract/docs.test.ts`: every flag, config key, code and tamper rule must have an entry, and
blocks tagged `<!-- test -->` are run or validated.

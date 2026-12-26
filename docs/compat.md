# Compatibility and the public surface

From v0.1.0 these are the public surface of wouldfail. A change to any of them is listed in the
changelog, and a breaking change is a minor version bump in 0.x, listed first in the release notes:

- CLI commands, flags and exit codes ([cli](cli.md), [exit codes](exit-codes.md))
- the JSON report, `schema/report.v1.json`, and the config, `schema/config.v1.json`
- the error and warning codes ([errors](errors.md))
- the Action's inputs, outputs and modes
- the sticky comment marker `<!-- wouldfail:sticky -->`
- the badge and history file formats
- the agent hook output shapes

CI snapshots this surface (`test/contract/public-surface.json`). A change that removes or changes
an item fails CI until `CHANGELOG.md` names the item under **Breaking**, **Deprecated** or
**Behaviour change**; additions only need the snapshot updated (`UPDATE_SURFACE=1`, reviewed).

**Report v1 is additive.** No field of a v1 report is removed or retyped. A report written by an
older v0.1 release still validates against the schema of any later v1 release, and CI checks a
committed v0.1 report against the current schema. Consumers should ignore fields they do not know.

**Deprecations** keep working for at least one minor release and 60 days, whichever is longer,
and print a `WF-W` warning that names the replacement.

**The `v0` Action tag** moves only on non-breaking releases. Pin a commit SHA for full control.

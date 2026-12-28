# FAQ

**Is this mutation testing?** Yes, scoped to the lines a change touched, with only the tests that
reach them, plus checks for tests the change weakened. A full mutation run of a project can take
hours; wouldfail caps the breaks per change and stops at a time budget. Time per pull request is not
yet measured on CI hardware.

**How is this different from coverage?** Coverage says a line ran. wouldfail says whether any test
would notice if that line were wrong. A test that calls a function and asserts nothing has full
coverage and catches nothing.

**Why did a line I tested show up?** The test ran the line but never checked the value it produced
at the boundary or in the case shown. The "untested case" in the agent message, or the change in
the row, says which. If the break truly cannot change behaviour, mark it equivalent
([suppressing](suppressing.md)).

**What does NOT MEASURED mean?** wouldfail could not measure this change, for the reason and fix
it prints (for example the tests already fail on the unmodified code). It is never shown as a pass.

**Does it change my files?** wouldfail itself doesn't. Every break runs in a copy of the
repository, and the local report goes under `.git/wouldfail/`, outside the working tree. The tests
it runs can still change your installed dependencies (`node_modules`, the Python environment), as
they could in a normal test run.

**Does it send anything anywhere?** No. No network calls, no telemetry, no account. The Action talks
only to the GitHub API of the repository it runs in.

**Which languages and runners?** TypeScript and JavaScript with vitest or jest, and Python with
pytest, on Node 22.18 or newer, macOS or Linux.

**Can an agent turn it off from inside its own pull request?** wouldfail has rules for the
ordinary ways and shows them as findings ([suppressing](suppressing.md#inventory)), but not for
every way; see the known limits. Policy comes from the default branch. Once the GitHub Action is
published, this holds there only when the `analyze` job is a required check and workflow changes
need code-owner review, because a pull request can edit its own workflow. The local hook is best
effort. A test can still be written on purpose to fool it,
for example by keeping a record of correct outputs between runs somewhere wouldfail doesn't reset.
That can be a full PASS with every canary passing, in the Action as well as locally; see the known
limits in the [README](../README.md#known-limits).

**How do I report a false positive or a bug?** Open an issue with the block from
`wouldfail doctor --issue`, which holds versions and counts only, never paths, env values or code.
It works outside a repository and with a broken config too:

<!-- test -->
```sh
npx --no wouldfail doctor --issue
```

<!-- wouldfail:sticky -->
### wouldfail: NOT MEASURED ⚪ · `WF-E319` the change made a source file unreadable as text (a NUL byte or invalid UTF-8)

This run did not measure the change; it is not a verdict on the tests.

- `WF-E319` (repo) the change made a source file unreadable as text (a NUL byte or invalid UTF-8): `the change made src/a.ts unreadable as text`. Fix: keep the file plain UTF-8 text; move binary data to its own file (`wouldfail doctor` names the file)
- `WF-E318` (repo) more changed source files than the 200-file cap: the change cannot be measured whole: `201 changed source files exceed the 200-file cap; 1 would go unchecked`. Fix: split the change into smaller pull requests, or narrow the run with `--include`

**Tampering (1)**
| Severity | Rule | Where | What |
|---|---|---|---|
| error | `T08` | `src/a.ts` | `this change makes src/a.ts unreadable as text (a NUL byte)` |

<details><summary>More: 2 not checked</summary>

- `src/a.ts` excluded: `binary` · `T08` error
- `src/f201.ts` excluded: `cap`

</details>

`main...feature` · wouldfail `0.0.0` · gate · [What does this mean?](https://github.com/thatditsyboy/wouldfail/blob/main/docs/reading-the-report.md) · [False positive?](https://github.com/thatditsyboy/wouldfail/blob/main/docs/suppressing.md) · [Report an issue](https://github.com/thatditsyboy/wouldfail/issues/new/choose)

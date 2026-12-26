# Spec: `--no-bail` and the per-test fields the study needs (for the Phase 3 builder)

Owner: research lead (Track S). Status: **spec, not built.** The study needs it **by Dec 27** (Addendum B freezes the tool build). It implements the `--no-bail` study flag that PLAN §3.4 AI-acc accepted (03 §5.4 step 8).

It is consumed by [protocol.md](protocol.md) §4, run N, and by `study/analysis/analyze.py`. It is additive to report schema v1 (02 §3.1 versioning: additive fields, same `schemaVersion`).

## 1. Why

**M3 needs two facts per test case `t` (the headline, P1).** "Hollow new tests" = new or modified test cases that reach at least one scored mutant and catch none. That needs:
- `reached(t)`: the scored mutants whose covering tests include `t`
- `caught(t)`: the mutants for which `t` **failed**

**Report v1 gives neither completely:**
- `killedBy` is only the **first** failing test, because FR-27 bails on the first failure.
- `coveringTests` is capped at 20.
- Nothing lists which test cases the change added or modified.

## 2. CLI

| Item | Spec |
|---|---|
| Flag | `--no-bail` (boolean, default off). CLI context only |
| Hook and Action | Ignored with a `WF-W206` notice, like the other policy flags (R-WD2, R-WD3). It must never reach `hook` or the Action |
| Config | **Not** a config key (same reasoning as `strictBaseline`, R-WD3): a repo can't turn it on for its own runs |
| Help text | `--no-bail  run every selected test for every mutant and record all failures (slower; for studies)` |

## 3. Behaviour

1. **Run every test.** For every executed mutant, run **every** selected test to completion, instead of stopping at the first failure.
   - vitest: no `--bail`.
   - jest: no `--bail`.
   - pytest: no `-x` / `--maxfail`.
   - `--cmd`: unchanged; the command decides, and `failingTests` is `null` for those packages.
2. **Statuses don't change.** A mutant is `killed` iff ≥1 selected test failed (or it threw while loading, reason `load-error`), exactly as without the flag. `timeout`, `invalid`, `not-run`, `survived` and `uncovered` keep their meanings.
   - **Invariant (P0 test):** on the same tree and seed, the status of every fingerprint is identical with and without `--no-bail`. The study relies on this to treat a status difference between runs A and N as flakiness.
3. **`killedBy` is unchanged:** the first failing test in the runner's reported order (02 §2.8), so A and N agree on it too.
4. **Timeouts:**
   - If a mutant hits its timeout, `failingTests` lists the failures observed before the kill, and `failingTestsComplete` is `false`.
   - Otherwise `failingTestsComplete` is `true`.
5. **Budget** accounting is unchanged. Mutants the budget can't reach end `not-run` as today. The study raises `--budget` instead.
6. **Baseline and canaries** are unchanged: the baseline runs twice, at least 2 canaries. Canaries must still survive, so all their tests pass and `failingTests` is `[]`.

## 4. Report fields (additive)

```ts
run: {
  ...,
  noBail: boolean;                         // true when --no-bail was in effect
  changedTests: {                          // test cases the range added or modified (all modes; empty if none)
    id: string;                            // canonical test ID of the entity (section 5)
    file: string;                          // repo-relative POSIX path
    change: "added" | "modified";          // "modified" = body or name changed; pure moves/renames are not listed
    pattern: string;                       // anchored JS/Python-compatible regex matching every runtime ID of the entity
  }[];                                     // sorted by (file, id)
};
mutants: {
  ...,
  coveringTests: string[];                 // with --no-bail: NOT capped at 20 (all probe-attributed tests)
  coveringTestsTruncated: boolean;         // true only when the 20 cap was applied (never with --no-bail)
  failingTests: string[] | null;           // --no-bail: every selected test that failed on this mutant, sorted, unique;
                                           // null without --no-bail and for --cmd packages
  failingTestsComplete: boolean | null;    // false when a timeout cut the run short; null when failingTests is null
}[];
```

**Determinism (NFR-03).** All three arrays are sorted by code point. JSON stays byte-identical for a seed, apart from `timing` and `run.startedAt`.

## 5. Test IDs must be one format everywhere

`coveringTests`, `failingTests`, `killedBy` and `changedTests[].id` use the **same string** for the same test case. The analysis joins on them.

| Runner | ID |
|---|---|
| vitest, jest | `<repo-relative test file>::<suite chain and test name joined by " > ">` (the SP1 `fullTestName`, PLAN §3.6.5) |
| pytest | the pytest node ID, made repo-relative: `tests/test_x.py::TestCls::test_y[param-1]` |

**`changedTests[].pattern`** covers parametrised tests, whose runtime IDs differ from their static entity:
- A plain test: `^<escaped id>$`.
- pytest `@pytest.mark.parametrize`: `^<escaped id>\[.*\]$`.
- `it.each` / `test.each` with format placeholders (`%s`, `%d`, `%i`, `%p`, `%j`, `%o`, `%#`, `$var`): the escaped template with each placeholder replaced by `.*?`, anchored.
- A test name built at runtime (template literal with `${}` or a non-literal name): `^<escaped file>::.*$` for the enclosing `describe`, with `change` as computed. This is coarse but never misses.

**Entity extraction is the tamper engine's (Phase 5, 03 §3).**
- A test case is `added` if no entity with the same name exists at base.
- It is `modified` if its body text differs after whitespace normalisation.
- Renames and moves recognised by the tamper engine's rename handling (negative controls in the 05b corpus) are **not** listed.
- If Phase 5 isn't merged when this lands, Phase 3 ships the fields with the extractor stubbed to `[]` behind a test that fails until Phase 5 fills it. The study can't run without it, so the Dec 27 freeze needs Phase 5's extractor.

## 6. Acceptance tests (proposed IDs for QA; phase 3, P0 for the study build)

| ID | Fixture | Assert |
|---|---|---|
| TC-NBL-001 | a mutant two tests kill (vitest, jest, pytest) | `--no-bail`: `failingTests` has both IDs, sorted; `killedBy` = the first in runner order; without the flag `failingTests` is `null` |
| TC-NBL-002 | the 3 corpus `agent-pr` branches, same seed | per fingerprint, status with `--no-bail` == status without (the A = N invariant) |
| TC-NBL-003 | hook and Action contexts | `--no-bail` ignored with exactly one `WF-W206`; no `failingTests` in the output |
| TC-NBL-004 | a file with > 20 covering tests | `coveringTests` complete and `coveringTestsTruncated: false` with `--no-bail`; capped and `true` without |
| TC-NBL-005 | an infinite-loop mutant (BT-4 lines) | `timeout`, `failingTestsComplete: false` |
| TC-NBL-006 | added test, modified test, renamed test, moved test, `it.each` table, `@parametrize` | `changedTests` lists exactly the added and modified ones; each `pattern` matches every runtime ID in `coveringTests` for it and nothing from other tests |
| TC-NBL-007 | ID consistency | every element of `failingTests` appears in the run's selected tests, and in `coveringTests` when the probe attributed it |
| TC-NBL-008 | determinism | two `--no-bail` runs byte-identical after stripping `timing` and `run.startedAt` |

## 7. Out of scope

- No new status, and no change to scoring, verdicts or exit codes.
- No change to the default (bail) path's speed: BT-8 and BT-9 are measured without the flag.
- No `--no-bail` in the agent or markdown reporters; the fields appear in JSON only.

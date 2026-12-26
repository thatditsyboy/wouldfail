# Competitor output samples for the parser tests (DX-3)

No competitor was run to make these (CPU-light rule; the idle window runs them with wouldfail in one session).

| File | What | Source |
|---|---|---|
| `mutagate-rc1-golden.out` | Two `run --sync --json` Results (a StrykerJS and a mutmut target), recorded by mutagate's own golden suite, framed as `harness/mutagate_all.sh` prints them | `keyboardsamurai/mutagate` tag `v1.0.0-rc.1` (commit `cf1fe1c8631c9fbc3acad219f685bfd9fd4c6404`), `test/golden/results.json` (blob `2928dca10be4bc99dbd3cd7297dba4a8fb112fae`), keys `stryker` and `mutmut`, field `result`, unchanged. MIT |
| `supercov-doc-record.jsonl` | One mutant record as `supercov runs <id> mutants --json` lists it | `supercorp-ai/supercov` tag `v5.1.0`, `docs/design/mutants.md` (blob `a11515ba878f06a343cc3545010ab778d13fb984`), section "JSON", first record, unchanged. MIT |

**What the samples don't cover:**
- **Supercov:** the reply line of `supercov mutants --json` (`run`, `summary`, `gate`, `error`) and the strong statuses (`killed`, `survived`, `timeout`) are shaped from the v5.1.0 GitHub Action code (`action/mutants.mjs`, which reads exactly those fields) and the status table in the same design doc. No Supercov output was recorded.
- **Fixture-shaped files:** the tests build these in code, following the same schemas.

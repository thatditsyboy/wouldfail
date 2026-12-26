---
"wouldfail": minor
---

JS/TS mutant generation: nine operator classes (boundary, equality, negate, logical, return, arithmetic, constant, boolean, delete), the skip list, multi-line overlap with changed lines, inline `wouldfail-ignore` suppression with a reason, the `equivalent` config list and the clamp rule, line-first sampling within `maxMutants`, and stable fingerprints. `wouldfail --dry-run` lists the mutants a run would execute (`--format json` for the machine form) and `wouldfail doctor --mutants` adds them to the doctor report. Nothing is executed yet; the run command lands in a later pre-release.

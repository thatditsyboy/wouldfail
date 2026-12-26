---
"wouldfail": patch
---

A report with verdict `error` (NOT MEASURED) no longer carries a score, even when some breaks ran before the run stopped. `summary.score` is `null` on every such report, and the Action's `score` output is empty. `summary.caught`, `summary.scored` and `summary.counts` still say what did run.

Scripts that read `summary.score` should treat `null` as "not measured", never as 0.

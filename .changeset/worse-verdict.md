---
"wouldfail": patch
---

A run no longer reads PASS when breaks without a result (stopped by the budget, or whose test run ended early) would make it WARN if they counted as missed. The report shows the worse verdict and score and says how many breaks that is and why. Exit codes do not change.

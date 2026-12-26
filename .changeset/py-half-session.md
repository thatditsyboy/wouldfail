---
"wouldfail": patch
---

A pytest session that ends early with exit 0 no longer counts as a run the tests survived: when a test that should have run is missing from the results, the break is reported as invalid and counted as unknown, and a canary in that state fails the run (WF-E312).

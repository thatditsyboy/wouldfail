---
"wouldfail": patch
---

A test runner that exits with an error on unmodified code is no longer taken as a green baseline when its results name no failing test. A runner that crashed before any test is WF-E332, one that fails although every test passes is WF-E306, and the report quotes what the runner said. Obsolete snapshots, type errors in source files under vitest's type checking and a project's own jest reporter no longer make a run fail.

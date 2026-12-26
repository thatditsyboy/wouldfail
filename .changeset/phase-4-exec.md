---
"wouldfail": minor
---

Python changes are now checked end to end. wouldfail picks the project's interpreter (an active virtualenv, `.venv`, `venv`, poetry, then `python3`), refuses one that the change itself supplies, runs the changed `.py` files' mutants under pytest with per-test selection, load proof and canaries, and reports the interpreter by name and version. Files with a PEP 263 coding cookie are mutated in their own encoding, and `# wouldfail-ignore: <reason>` suppresses a line. A `return` of a string now becomes `""` and a returned number `0` (or `1` for `0`), as for TypeScript, and `--dry-run` works with an interpreter that has no pytest.

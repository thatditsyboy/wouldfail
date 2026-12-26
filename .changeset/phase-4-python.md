---
"wouldfail": minor
---

Python support groundwork: the bundled stdlib helper now generates mutants for Python source on the changed lines (all nine operator classes), checks each one with `compile` and a bytecode comparison, marks clamp-shaped boundary mutants as likely equivalent, and keeps CRLF, BOM and declared encodings intact. It also finds the tests that import a changed module, and a small pytest plugin records which tests reach each changed line and whether the mutated module loaded.

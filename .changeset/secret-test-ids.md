---
"wouldfail": patch
---

Security: a failing test whose name holds a secret (a parametrised `test_login[ghp_…]`, a vitest `it.each` title) no longer leaks it. Every test ID, failure message and other free-text field is redacted when it enters the report, before anything is cut short, so `--format json`, the Action's results artifact, job log, summary and PR comment, the hook's answer and `last-report.json`, and `--debug` logs all carry `[redacted]` instead. The redactor also catches tokens glued to a name, URL-encoded JWTs and PEM keys written with `\n`, URL-encoded or cut before their end line. A re-run command that would name a redacted test is left out with a note.

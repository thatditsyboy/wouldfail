---
"wouldfail": minor
---

Core of the check: the full error catalogue (WF-E and WF-W codes), structured logs (`--verbose`, `--debug`, `--log-format json`), config v1 (`wouldfail.config.json` with comments, or `[tool.wouldfail]` in `pyproject.toml`) with validation and base-ref policy in hook and Action mode, hardened git range and diff handling, and file classification. `wouldfail doctor` shows the scope a run would check. The run command itself lands in a later pre-release.

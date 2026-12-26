---
"wouldfail": minor
---

The GitHub Action and `wouldfail init`. The Action has four modes: `precheck` runs before any install step and fails the job on tamper errors found with git alone; `analyze` runs in the read-only job, applies only the inputs that tighten the base branch's policy, writes the results, annotations, job summary and outputs, and gates in gate mode; `report` posts one sticky PR comment and never shows a pass over a failed or cancelled analyze job; `badge` keeps a 20-push test-strength badge on its own branch in one commit. `wouldfail init` writes the pull request and badge workflows, the Claude Code, Codex, skill and AGENTS.md integrations, and a commented config file.

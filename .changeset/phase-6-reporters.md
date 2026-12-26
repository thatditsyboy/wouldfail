---
"wouldfail": minor
---

Reports for reviewers and agents: `--format markdown` prints the sticky PR comment and `--format agent` prints the message a coding agent reads, both built so that nothing a repository contains (file names, test names, code) can become a link, HTML, a mention or an instruction. Every untrusted string now passes through one escape module with a channel for markdown, workflow commands and agent text.

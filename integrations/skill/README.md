# skill

The standalone Agent Skill (03 §1.5.7, 03b A2), in [`wouldfail/`](wouldfail/):

| Path | Loaded |
| --- | --- |
| `wouldfail/SKILL.md` | When the agent activates the skill (body well under 500 lines) |
| `wouldfail/references/reading-the-output.md` | Only when the agent needs the row formats and statuses |
| `wouldfail/references/rules.md` | Only when the agent needs the tamper rule list or the equivalence claim |

`wouldfail init --agent skill` writes it to `.agents/skills/wouldfail/` (Codex, Copilot, Gemini,
OpenCode) and, when Claude is selected, to `.claude/skills/wouldfail/`. The frontmatter uses only
the fields the Agent Skills spec allows (`name`, `description`, `license`, `compatibility`,
`metadata`), so the same file also packages for claude.ai and the Skills API.

Validate with `skills-ref validate integrations/skill/wouldfail` (results in
`docs/agents/sources.md`). `metadata.version` tracks `package.json` (a test checks it).

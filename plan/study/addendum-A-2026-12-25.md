# Addendum A: the frozen sample frame of a pre-registered study (2026-12-25)

This belongs to a study registered on 2026-12-18. The SHA-256 of its registration is
`13c01cf7242813f4e37c245a5bc0ff76df398419c3a3502e8f66e36506125eb0`, timestamped with OpenTimestamps that day. The registration, its amendments and the files below will be published with the results.

**The lists of pull requests the study draws from are now frozen.** This was done before the random seed that sets their order existed (drand round 6761846, 2026-12-26T12:00:00Z). No pull request from them had been run.

| File | SHA-256 |
|---|---|
| Agent pull requests (`candidates.jsonl`) | `ee672d939d7fa65df356e5c152d84b55040effeff50eb45ab687dfe84e1a9b2f` |
| Control frame (`controls.jsonl`) | `8ebdf8fbbc95ab5e164fbc3f2777e8024ab8533c237af39c188f4700425ec028` |
| Harvest funnel (`funnel-harvest.json`) | `23f29e25b37b976012f51e41bec229722a9a70c3c5c3c5330d3b277b8f7def3e` |
| Control funnel (`funnel-controls.json`) | `40717e1714d6c7062dab4266141aed88298edbc62002e85ee33f92ddb2ad8e53` |
| Excluded repositories, reasons and counts (`excluded.json`) | `92357b09dc7d675c9834b86af9a529443a3a575e653fb87d456763c631965220` |
| Same-name repositories that were kept, with reasons (`same-name-notes.json`) | `bd2b9cb6c91581de48d14b4073833da5d5b00d2d20bbae2aebf530f6769ea8e3` |

- **Pools of agent pull requests, frozen of target:** Claude 160 of 168, Copilot 165 of 168, Codex and other agents pooled 83 of 84 (no pull request by Codex was found within its registered time limit). Another 184 pull requests are in secondary lists, which are not analysed.
- **Control frame:** 341,483 pull requests from 241 repositories. The controls themselves are matched from it later, as registered.
- **Removed because their repository was used to develop or pilot our tool:** 12 agent pull requests from the pools, 6 from the secondary lists and 36,421 from the control frame.
- All three pools are slightly below target. They were frozen as they were, as our amendment of 2026-12-23 provides.
- **Two repositories share their last name with an excluded one but are different projects.** They were checked by hand and kept. Their names and the reasons are held privately, like the lists, and will be published with the results.
- Nothing in these files changes from here on. Any deviation will be published.

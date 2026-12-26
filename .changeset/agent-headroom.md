---
"wouldfail": patch
---

Agent feedback now keeps room under its 3,500-byte limit in the worst case. Fields are cut in bytes, long paths are shortened in the middle (the full path stays in the full report), long lists shrink before tamper findings ever would, and the fixed instructions are shorter. The Action's agent block uses the same budget as the hook and `--format agent`.

---
"wouldfail": minor
---

wouldfail now notices a guard no test exercises, such as `if (!ready) { … }`. When every break on an `if` line was caught, or the line has no other break, it also tries the condition as `false`. This belongs to the `negate` class, so `operators.negate: false` turns it off.

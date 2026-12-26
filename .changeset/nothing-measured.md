---
"wouldfail": minor
---

A change that gives wouldfail nothing to test is no longer reported as a pass. When changed code runs but no break fits it, or every break was equivalent or suppressed, the verdict is `unmeasured`: every format says NO BREAKS TO RUN and names the files, and the badge says "no breaks to run". The exit code stays 0 and the hook allows it. Set `failOnUnmeasured` in the config to fail such a change instead. A change with only guards such as `if (!ready) { … }` now has them tested. "Every break was caught" appears only when it is true.

Scripts that read `summary.verdict` need to accept the new value.

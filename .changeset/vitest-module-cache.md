---
"wouldfail": patch
---

vitest's on-disk module cache (`fsModuleCache`) is off in every run, also when the project turns it on, so a test cannot edit a cached module that a later run loads. When wouldfail cannot make sure of that, the run is NOT MEASURED (`WF-E331`).

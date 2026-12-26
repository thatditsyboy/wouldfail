---
"wouldfail": patch
---

When the tests fail before anything is measured, the pull request comment now names up to three failing tests, or the file the first failure could not find, and the Action's job log has the full message, with test names that cannot issue runner commands. A change that moves the project's declared Node (`engines.node`, `.nvmrc`, `.node-version`, `.tool-versions`) so that it excludes the Node the tests ran on gets the new notice `WF-W209` instead of a silent pass; it never fails the check.

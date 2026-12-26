---
"wouldfail": patch
---

A changed test file the tamper rules cannot read no longer slips through as a pass. Test files are now read the way the test runner reads them. A head test that does not parse or is over 4 MiB is NOT MEASURED with WF-E327. Changed Python tests with no Python 3.10 or newer to read them are NOT MEASURED with WF-E326. A test whose base version cannot be read gets a T-UNREAD warning.

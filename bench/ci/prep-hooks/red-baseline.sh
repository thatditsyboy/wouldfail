#!/usr/bin/env bash
# PREP_HOOK for BT-7 variant (c) (TC-BEN-107): a related test fails at head -> WF-E306.
# Committed, because wouldfail measures the head commit, not the working tree.
set -euo pipefail
cat >> test/backoff.test.ts <<'TS'

it("bench: red baseline", () => {
  expect(1).toBe(2);
});
TS
git commit -qam "bench: red baseline"

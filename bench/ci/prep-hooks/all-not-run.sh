#!/usr/bin/env bash
# PREP_HOOK for BT-7 variant (d) (TC-BEN-107): a 20 s related test with --budget 10, so every
# selected mutant ends not-run -> WF-E307. Committed, like red-baseline.sh.
set -euo pipefail
cat >> test/backoff.test.ts <<'TS'

it("bench: slow", async () => {
  await new Promise((resolve) => setTimeout(resolve, 20_000));
  expect(nextDelay(0, opts)).not.toBeNull();
}, 60_000);
TS
git commit -qam "bench: slow related test"

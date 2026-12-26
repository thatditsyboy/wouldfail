#!/usr/bin/env bash
# Drive mutagate without an agent: register + run every test file the PR touched,
# synchronously, as `mutagate run <test> --sync --json` (the documented manual path).
MG="$1"
for t in $(git diff --name-only main...HEAD | grep -E '(\.test\.[jt]s$|(^|/)test_[^/]*\.py$)'); do
  echo "=== $t"
  "$MG" run "$t" --sync --json --repo "$PWD"
  echo "=== rc=$?"
done

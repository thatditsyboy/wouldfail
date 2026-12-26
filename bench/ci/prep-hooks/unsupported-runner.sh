#!/usr/bin/env bash
# PREP_HOOK for BT-7 variant (a) (TC-BEN-107): vitest 2.x, an unsupported runner version -> WF-E304.
set -euo pipefail
rm -f node_modules
ln -s "$BENCH_DEPS/js-vitest2/node_modules" node_modules

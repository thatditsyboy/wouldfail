#!/usr/bin/env bash
# PREP_HOOK for BT-15 (TC-BEN-115): the fixture's node_modules without typescript (tsconfig.json stays).
# Runs inside the fresh clone made by harness/prep.sh. FX and BENCH_DEPS come from run_tool.sh.
set -euo pipefail
case "$FX" in fx-vitest-ts) src="$BENCH_DEPS/js-vitest/node_modules" ;; fx-jest-js) src="$BENCH_DEPS/js-jest/node_modules" ;; *) exit 0 ;; esac
rm -f node_modules
mkdir -p node_modules/.bin
for p in "$src"/*; do
  [ -e "$p" ] || continue
  name="$(basename "$p")"
  [ "$name" = typescript ] && continue
  ln -s "$p" "node_modules/$name"
done
for b in "$src"/.bin/*; do
  case "$(basename "$b")" in tsc|tsserver) continue ;; esac
  ln -s "$b" "node_modules/.bin/$(basename "$b")"   # npm's relative .bin links still resolve through this
done
echo node_modules >> .git/info/exclude

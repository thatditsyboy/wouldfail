#!/usr/bin/env bash
# prep.sh <fixture> <branch> <dest>
# Fresh clone of a built fixture repo at <branch>, with prebuilt deps linked in.
# The clone has an origin remote whose main == base, so tools can diff origin/main...HEAD.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
FX="$1"; BR="$2"; DEST="$3"
DEPS="${BENCH_DEPS:-$HERE/../deps}"
rm -rf "$DEST"
git clone -q --no-hardlinks "$HERE/build/$FX" "$DEST"
git -C "$DEST" checkout -q "$BR"
git -C "$DEST" branch -q -f main origin/main 2>/dev/null || true
git -C "$DEST" config user.email bench@fixtures.invalid
git -C "$DEST" config user.name bench
if [ -n "${REAL_NM:-}" ] && [ "$FX" != fx-pytest-py ]; then
  # some tools resolve the runner from a scratch copy and need a real directory (APFS clone, cheap)
  case "$FX" in fx-vitest-ts) cp -cR "$DEPS/js-vitest/node_modules" "$DEST/node_modules" ;; fx-jest-js) cp -cR "$DEPS/js-jest/node_modules" "$DEST/node_modules" ;; esac
  exit 0
fi
case "$FX" in
  fx-vitest-ts) ln -s "$DEPS/js-vitest/node_modules" "$DEST/node_modules" ;;
  fx-jest-js)   ln -s "$DEPS/js-jest/node_modules" "$DEST/node_modules" ;;
  fx-pytest-py) ln -s "$DEPS/py-project/.venv" "$DEST/.venv" ;;
esac

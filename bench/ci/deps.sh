#!/usr/bin/env bash
# deps.sh <deps-dir>
# Installs the runner deps the bench-corpus job needs, from the lockfiles in bench/ci/deps/, into the
# layout harness/prep.sh expects ($BENCH_DEPS/js-vitest/node_modules, js-jest, py-project/.venv) plus
# js-vitest2 (BT-7) and defu (BT-10). No competitor tools: those are installed by bench/corpus/run.sh
# deps, only for the Phase 9 same-session competitor re-runs.
# Network is needed once. npm installs run with --ignore-scripts; Python wheels are hash-checked.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:?usage: deps.sh <deps-dir>}"
PY="${BENCH_PYTHON:-python3.12}"
mkdir -p "$OUT"
for d in js-vitest js-jest js-vitest2 defu; do
  mkdir -p "$OUT/$d"
  cp "$HERE/deps/$d/package.json" "$HERE/deps/$d/package-lock.json" "$OUT/$d/"
  (cd "$OUT/$d" && npm ci --ignore-scripts --no-audit --no-fund)
done
"$PY" -m venv "$OUT/py-project/.venv"
"$OUT/py-project/.venv/bin/python" -m pip install --quiet --require-hashes --no-deps \
  -r "$HERE/deps/py-project/requirements.txt"
"$OUT/py-project/.venv/bin/python" -m pytest --version

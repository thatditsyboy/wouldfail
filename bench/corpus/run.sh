#!/usr/bin/env bash
# wouldfail benchmark corpus: end-to-end runner.
#   ./run.sh deps | build | oracle | tools [tool ...] | score | all
# Tool installs are pinned and use --ignore-scripts. Nothing here needs an account or token.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BENCH="$(cd "$HERE/.." && pwd)"
DEPS="${BENCH_DEPS:-$BENCH/deps}"
TOOLS="${BENCH_TOOLS:-$BENCH/tools}"
export UV_CACHE_DIR="${UV_CACHE_DIR:-$BENCH/.uvcache}"

# tool -> fixtures it supports (language support per each tool's README)
matrix() {
  case "$1" in
    tautest|mutantgate|stryker) echo "fx-vitest-ts fx-jest-js" ;;
    mutmut) echo "fx-pytest-py" ;;
    *) echo "fx-vitest-ts fx-jest-js fx-pytest-py" ;;
  esac
}
ORDER="testguard honest-smell killdiff killdiff-max tejgokani honest-tests tautest mutantgate stryker mutmut mutagate mutagate-rc1 supercov"

deps() {
  mkdir -p "$DEPS/js-vitest" "$DEPS/js-jest" "$DEPS/py-project" "$DEPS/py-tools" "$TOOLS"
  cat > "$DEPS/js-vitest/package.json" <<'EOF'
{ "name": "bench-deps-vitest", "private": true,
  "devDependencies": { "vitest": "4.1.12", "@vitest/coverage-v8": "4.1.12", "typescript": "5.9.3",
    "@stryker-mutator/core": "9.6.1", "@stryker-mutator/vitest-runner": "9.6.1",
    "killdiff": "0.1.1", "tautest": "2.1.5", "mutantgate": "1.0.0" } }
EOF
  cat > "$DEPS/js-jest/package.json" <<'EOF'
{ "name": "bench-deps-jest", "private": true,
  "devDependencies": { "jest": "29.7.0",
    "@stryker-mutator/core": "9.6.1", "@stryker-mutator/jest-runner": "9.6.1",
    "killdiff": "0.1.1", "tautest": "2.1.5", "mutantgate": "1.0.0" } }
EOF
  (cd "$DEPS/js-vitest" && npm install --ignore-scripts --no-audit --no-fund)
  (cd "$DEPS/js-jest" && npm install --ignore-scripts --no-audit --no-fund)
  (cd "$DEPS/py-project" && uv venv -q --python 3.12 .venv && uv pip install -q --python .venv/bin/python pytest==8.4.2 mutmut==3.8.1)
  clone() { [ -d "$TOOLS/$2" ] || git clone -q "https://github.com/$1.git" "$TOOLS/$2"; git -C "$TOOLS/$2" checkout -q "$3"; }
  # commits benchmarked on 2026-12-06
  clone tejgokani/bitecheck tejgokani_bitecheck cad5cff
  clone SiluPanda/testguard SiluPanda_testguard 33d9d9e
  clone keyboardsamurai/mutagate keyboardsamurai_mutagate 39fe357
  clone moelsaka01/honest-tests moelsaka01_honest-tests e23e02c
  (cd "$DEPS/py-tools" && uv venv -q --python 3.12 .venv && uv pip install -q --python .venv/bin/python "$TOOLS/tejgokani_bitecheck")
  (cd "$TOOLS/SiluPanda_testguard" && CGO_ENABLED=0 go build -trimpath -o bin/testguard ./cmd/testguard)
  # added 2026-12-12 (DX-3): release artifacts pinned by exact version and SHA-256 (from the release's own
  # SHA256SUMS for mutagate, and GitHub's asset digest for Supercov)
  fetch https://github.com/keyboardsamurai/mutagate/releases/download/v1.0.0-rc.1/mutagate-v1.0.0-rc.1.tgz \
    5acc7fadd886b277b27c07d84cab4ca724f019b555107c3948516140fec5705f "$TOOLS/mutagate-v1.0.0-rc.1.tgz"
  mkdir -p "$TOOLS/mutagate-1.0.0-rc.1" && tar -xzf "$TOOLS/mutagate-v1.0.0-rc.1.tgz" -C "$TOOLS/mutagate-1.0.0-rc.1"
  local sc="" sc_sha=""
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) sc=supercov-cli-darwin-arm64-5.1.0.tgz; sc_sha=1dc7353b88fdf198f2ba5b85fc0a8cd3a0c497a3e9997614417f805808f8d252 ;;
    Linux-x86_64) sc=supercov-cli-linux-x64-gnu-5.1.0.tgz; sc_sha=ae273e75fe7c74939e1cdd8a0a19963707bfa78be32c5e108b633bb51734631a ;;
    *) echo "supercov: no pinned 5.1.0 build for $(uname -s)-$(uname -m); skipped" >&2 ;;
  esac
  if [ -n "$sc" ]; then
    fetch "https://github.com/supercorp-ai/supercov/releases/download/v5.1.0/$sc" "$sc_sha" "$TOOLS/$sc"
    mkdir -p "$TOOLS/supercov-5.1.0" && tar -xzf "$TOOLS/$sc" -C "$TOOLS/supercov-5.1.0"
  fi
}

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fetch() {  # url sha256 dest: download once, refuse anything whose checksum differs
  if [ -f "$3" ] && [ "$(sha256 "$3")" = "$2" ]; then return 0; fi
  curl -fsSLo "$3.part" "$1"
  if [ "$(sha256 "$3.part")" != "$2" ]; then echo "checksum mismatch for $1" >&2; rm -f "$3.part"; return 1; fi
  mv "$3.part" "$3"
}

tools() {
  local sel="${*:-$ORDER}"
  for t in $sel; do
    for fx in $(matrix "$t"); do
      "$HERE/harness/run_tool.sh" "$t" "$fx" agent-pr r1 || true
      "$HERE/harness/run_tool.sh" "$t" "$fx" agent-pr r2 || true   # determinism
      "$HERE/harness/run_tool.sh" "$t" "$fx" clean-pr r1 || true   # verdict false positives
    done
  done
}

case "${1:-all}" in
  deps) deps ;;
  build) python3 -I "$HERE/build.py" ;;
  oracle) python3 -I "$HERE/harness/oracle.py" ;;
  tools) shift; tools "$@" ;;
  score) python3 -I "$HERE/harness/score.py" ;;
  all) deps; python3 -I "$HERE/build.py"; python3 -I "$HERE/harness/oracle.py"; tools; python3 -I "$HERE/harness/score.py" ;;
  *) echo "usage: $0 deps|build|oracle|tools [tool...]|score|all" >&2; exit 2 ;;
esac

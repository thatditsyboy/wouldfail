#!/usr/bin/env bash
# real_defu.sh <tool> <run-id>
# Real-world check on unjs/defu PR #111 (base 59d0f6a367e3 -> head 4111333b7f83), the PR mutantgate
# published a benchmark for. Same deps as their doc: vitest 4.1.12, Stryker 10.1.1, TS 5.9.3.
# Needs: $BENCH/real/defu-src (git clone of unjs/defu) and $BENCH/deps/defu (npm install --ignore-scripts).
set -uo pipefail
TOOL="$1"; RID="$2"
CORPUS="$(cd "$(dirname "$0")/.." && pwd)"; BENCH="${BENCH_ROOT:-$(cd "$CORPUS/.." && pwd)}"
NM="$BENCH/deps/defu/node_modules"; RES="${BENCH_RESULTS:-$BENCH/results}/defu"; mkdir -p "$RES"
TAG="$TOOL.$RID"; REPO="$BENCH/work/defu/$TAG"; SB="$BENCH/work/sandbox/defu/$TAG"
rm -rf "$REPO" "$SB"; mkdir -p "$SB/home" "$SB/tmp"
git clone -q --no-hardlinks "$BENCH/real/defu-src" "$REPO"; cd "$REPO"
git checkout -q -b pr 4111333b7f83; git branch -q -f main 59d0f6a367e3
if [ "$TOOL" = mutagate ]; then cp -cR "$NM" node_modules; else ln -s "$NM" node_modules; fi
echo node_modules >> .git/info/exclude
PATH="$REPO/node_modules/.bin:$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin"
E=(env -i HOME="$SB/home" TMPDIR="$SB/tmp" XDG_CACHE_HOME="$SB/home/.cache" PATH="$PATH" NO_COLOR=1 LANG=en_US.UTF-8)
case "$TOOL" in
  mutantgate)
    printf '{ "testRunner": "vitest", "mutate": ["src/**/*.ts"], "coverageAnalysis": "perTest", "jsonReporter": { "fileName": "reports/mutation/mutation.json" }, "concurrency": 4 }\n' > stryker.conf.json
    CMD=(node "$NM/mutantgate/dist/src/cli.js" --base main --head HEAD --threshold 70 --format json) ;;
  stryker-pkg)
    printf '{ "testRunner": "vitest", "mutate": ["src/**/*.ts"], "coverageAnalysis": "perTest", "reporters": ["json"], "jsonReporter": { "fileName": "reports/mutation/mutation.json" }, "concurrency": 4 }\n' > stryker.conf.json
    CMD=(node "$NM/@stryker-mutator/core/bin/stryker.js" run stryker.conf.json) ;;
  tautest)
    "${E[@]}" node "$NM/tautest/dist/index.js" init --yes --runner vitest --no-install > "$RES/$TAG.setup" 2>&1
    CMD=(node "$NM/tautest/dist/index.js" run --base main --json) ;;
  wouldfail) CMD=(node "$WOULDFAIL_BIN" main...HEAD --format json) ;;
  killdiff) CMD=(node "$NM/killdiff/dist/cli.js" main...HEAD --json) ;;
  tejgokani) CMD=("$BENCH/deps/py-tools/.venv/bin/bitecheck" --base main --head HEAD --no-transcript --cmd "npx vitest run" --json) ;;
  mutagate) CMD=("$BENCH/tools/keyboardsamurai_mutagate/scripts/mutagate" run test/defu.test.ts --sync --json --repo "$REPO") ;;
esac
S=$(python3 -I -c 'import time;print(time.time())')
"${E[@]}" "${CMD[@]}" > "$RES/$TAG.out" 2> "$RES/$TAG.err"; RC=$?
T=$(python3 -I -c "import time;print(round(time.time()-$S,1))")
cp reports/mutation/mutation.json "$RES/$TAG.mutation.json" 2>/dev/null; cp .tautest/report.json "$RES/$TAG.tautest.json" 2>/dev/null
printf '{"tool":"%s","run":"%s","rc":%s,"wall_s":%s}\n' "$TOOL" "$RID" "$RC" "$T" > "$RES/$TAG.meta.json"
echo "$TAG rc=$RC wall=${T}s dirty=$(git status --porcelain | tr '\n' ' ')"

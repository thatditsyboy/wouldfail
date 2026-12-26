#!/usr/bin/env bash
# run-gate.sh: measure BT-1..BT-18 on the bench corpus for one phase gate (PLAN §3.6.1, TC-BEN-119).
#
#   bench/ci/run-gate.sh --phase N --machine ID [--mode gate|informational] [--out DIR]
#                        [--previous FILE] [--defu-bar SECONDS] [--skip-deps] [--skip-defu]
#
# Run from the repo root after `npm ci --ignore-scripts`. It builds and packs wouldfail, installs
# the runner deps (bench/ci/deps.sh), builds the fixtures, checks the oracle, runs wouldfail through
# the same harness as the competitors (bench/corpus/harness/run_tool.sh) at defaults, 3 cold runs,
# then writes OUT/bt-report.{json,md} with bench/ci/bt_report.py. Rows measured depend on --phase:
#   >=2  BT-15 dry run      >=3  corpus runs, BT-7 variants, BT-14 signals, BT-10 defu, BT-15 no-TS
#   >=6  markdown/agent outputs (also cheap, so run from 3)   >=8  hook timings (BT-12, BT-13)
# BT-11 is read from bench/ttfr.csv (TC-BEN-111 measures the demo from a local registry).
# Machine IDs come from bench/env.json. Exit: bt_report.py's (1 = a gating row blocks) or 2 on setup.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CI="$ROOT/bench/ci"; H="$ROOT/bench/corpus/harness"
PHASE=""; MACHINE=""; MODE=informational; OUT=""; PREV=""; DEFU_BAR=2.5; SKIP_DEPS=0; SKIP_DEFU=0
while [ $# -gt 0 ]; do
  case "$1" in
    --phase) PHASE="$2"; shift 2 ;;
    --machine) MACHINE="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --previous) PREV="$2"; shift 2 ;;
    --defu-bar) DEFU_BAR="$2"; shift 2 ;;
    --skip-deps) SKIP_DEPS=1; shift ;;
    --skip-defu) SKIP_DEFU=1; shift ;;
    *) echo "run-gate: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$PHASE" ] && [ -n "$MACHINE" ] || { echo "run-gate: --phase and --machine are required" >&2; exit 2; }
grep -q "\"id\": \"$MACHINE\"" "$ROOT/bench/env.json" || { echo "run-gate: $MACHINE is not in bench/env.json" >&2; exit 2; }
OUT="${OUT:-$ROOT/bench/results/$(date -u +%Y-%m-%d)-ph$PHASE-$MACHINE}"
WORK="${BENCH_WORK_ROOT:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/wf-bench}"
mkdir -p "$OUT" "$WORK"
export BENCH_ROOT="$WORK" BENCH_DEPS="$WORK/deps" BENCH_WORK="$WORK/work"
log() { printf '\n== %s\n' "$*"; }

log "pinned corpora and fixture build"
(cd "$ROOT" && shasum -a 256 -c bench/PINS.sha256)
python3 -I "$ROOT/bench/corpus/build.py" > "$OUT/build.log"
git -C "$ROOT" diff --exit-code -- bench/corpus/ground-truth.json > /dev/null \
  || { echo "run-gate: build.py changed ground-truth.json; the corpus moved" >&2; exit 2; }

log "pack wouldfail"
(cd "$ROOT" && npm run build > "$OUT/npm-build.log" 2>&1)
rm -rf "$WORK/pkg" && mkdir -p "$WORK/pkg"
TGZ="$(cd "$ROOT" && npm pack --silent --pack-destination "$WORK/pkg" | tail -1)"
tar -xzf "$WORK/pkg/$TGZ" -C "$WORK/pkg"
export WOULDFAIL_BIN="$WORK/pkg/package/bin/wouldfail.cjs"
python3 -I - "$OUT" "$ROOT" "$WORK/pkg/$TGZ" "$MACHINE" <<'PY'
import hashlib, json, platform, subprocess, sys
out, root, tgz, machine = sys.argv[1:]
git = lambda *a: subprocess.run(["git", "-C", root, *a], capture_output=True, text=True).stdout.strip()
pkg = json.load(open(f"{root}/package.json"))
json.dump({"version": pkg["version"], "commit": git("rev-parse", "HEAD"), "dirty": bool(git("status", "--porcelain", "--", "src", "bin", "python")),
           "tarballSha256": hashlib.sha256(open(tgz, "rb").read()).hexdigest()}, open(f"{out}/tool.json", "w"), indent=1)
gt = open(f"{root}/bench/corpus/ground-truth.json", "rb").read()
json.dump({"groundTruthSha256": hashlib.sha256(gt).hexdigest(),
           "fixtures": {fx: v["shas"] for fx, v in json.loads(gt)["fixtures"].items()},
           "machine": machine, "platform": platform.platform(), "python": platform.python_version(),
           "node": subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip()},
          open(f"{out}/corpus.json", "w"), indent=1)
PY

if [ "$SKIP_DEPS" = 0 ]; then log "runner deps"; bash "$CI/deps.sh" "$BENCH_DEPS" > "$OUT/deps.log" 2>&1; fi

log "oracle (TC-BEN-100: 117 probes, 0 mismatches)"
python3 -I "$H/oracle.py" > "$OUT/oracle.log" 2>&1 || { tail -5 "$OUT/oracle.log"; echo "run-gate: oracle mismatches" >&2; exit 2; }
tail -1 "$OUT/oracle.log"

FIXTURES="fx-vitest-ts fx-jest-js fx-pytest-py"
rt() { BENCH_RESULTS="$OUT/$1" "$H/run_tool.sh" "${@:2}" || true; }

log "BT-15 dry run"
for fx in $FIXTURES; do rt dry wouldfail-dry "$fx" agent-pr d1; done

if [ "$PHASE" -ge 3 ]; then
  log "corpus: 3 cold runs per branch (BT-1..BT-6, BT-8, BT-9, BT-17 determinism, BT-18)"
  for fx in $FIXTURES; do
    for rid in r1 r2 r3; do rt corpus wouldfail "$fx" agent-pr "$rid"; rt corpus wouldfail "$fx" clean-pr "$rid"; done
    rt corpus wouldfail-md "$fx" agent-pr m1
    rt corpus wouldfail-agent "$fx" agent-pr a1
  done
  BENCH_RESULTS="$OUT/corpus" python3 -I "$H/score.py" > "$OUT/corpus/score.txt"

  log "BT-15 run without typescript"
  PREP_HOOK="$CI/prep-hooks/no-typescript.sh" rt no-typescript wouldfail fx-vitest-ts agent-pr nots1

  log "BT-7 cannot-measure variants"
  for v in unsupported-runner no-runner-deps red-baseline all-not-run; do
    extra=""; [ "$v" = all-not-run ] && extra="--budget 10"
    PREP_HOOK="$CI/prep-hooks/$v.sh" WOULDFAIL_ARGS="$extra" rt "variants/$v" wouldfail fx-vitest-ts agent-pr gate
    PREP_HOOK="$CI/prep-hooks/$v.sh" WOULDFAIL_ARGS="$extra --mode observe" rt "variants/$v" wouldfail fx-vitest-ts agent-pr observe
  done

  log "BT-14 SIGINT and SIGKILL to the wouldfail process only"
  for fx in $FIXTURES; do
    after=$(python3 -I -c "import json,glob,statistics as s;w=[json.load(open(f))['wall_s'] for f in glob.glob('$OUT/corpus/wouldfail/$fx.agent-pr.r*.meta.json')];print(round(max(1.0,0.4*s.median(w)),1) if w else 3)")
    for n in 1 2 3; do
      SIGNAL=INT SIGNAL_AFTER="$after" SIGNAL_SCOPE=pid SETTLE_S=2 rt signals wouldfail "$fx" agent-pr "int$n"
      SIGNAL=KILL SIGNAL_AFTER="$after" SIGNAL_SCOPE=pid SETTLE_S=2 rt signals wouldfail "$fx" agent-pr "kill$n"
    done
  done

  if [ "$SKIP_DEFU" = 0 ]; then
    log "BT-10 unjs/defu#111 cold"
    if [ ! -d "$WORK/real/defu-src/.git" ]; then
      mkdir -p "$WORK/real"
      git clone -q https://github.com/unjs/defu.git "$WORK/real/defu-src"
    fi
    git -C "$WORK/real/defu-src" cat-file -e 4111333b7f83^{commit}
    for n in 1 2 3; do BENCH_RESULTS="$OUT" "$H/real_defu.sh" wouldfail "r$n" || true; done
  fi
fi

if [ "$PHASE" -ge 8 ]; then
  log "BT-12 and BT-13 hook timings (n=30 each)"
  for n in $(seq 1 30); do
    BENCH_RESULTS="$OUT" "$H/hooks.sh" wouldfail fx-vitest-ts noop > /dev/null || true
    BENCH_RESULTS="$OUT" "$H/hooks.sh" wouldfail fx-vitest-ts agent > /dev/null || true
  done
  for n in $(seq 1 30); do BENCH_RESULTS="$OUT" "$H/hooks.sh" wouldfail-codex fx-vitest-ts noop > /dev/null || true; done
fi

log "BT report"
args=(--results "$OUT" --phase "$PHASE" --machine "$MACHINE" --mode "$MODE" --defu-bar "$DEFU_BAR")
if [ -z "$PREV" ]; then  # the latest committed report from the same machine (TC-BEN-119 regressions)
  PREV="$(ls -d "$ROOT"/bench/results/*-"$MACHINE" 2>/dev/null | grep -v -F "$OUT" | sort | tail -1 || true)"
  [ -n "$PREV" ] && PREV="$PREV/bt-report.json"
fi
[ -n "$PREV" ] && [ -f "$PREV" ] && args+=(--previous "$PREV")
python3 -I "$CI/bt_report.py" "${args[@]}"

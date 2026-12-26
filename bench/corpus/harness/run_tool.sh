#!/usr/bin/env bash
# run_tool.sh <tool> <fixture> <branch> <run-id>
#
# Runs one tool on a fresh clone of one fixture branch and records:
#   stdout/stderr, exit code, wall time, files the tool left in the repo (tracked changes and
#   untracked files), what it left in its private TMPDIR, and test processes still alive.
# Every run gets HOME and TMPDIR inside the bench dir, so no tool can read the real home
# (agent transcripts, caches) or leave temp files elsewhere. GitHub tokens are unset.
#
# Results: $BENCH_RESULTS/<tool>/<fixture>.<branch>.<run-id>.{out,err,meta.json,...}
#
# Optional knobs (defaults keep the 2026-12-06 competitor runs unchanged):
#   WOULDFAIL_BIN   path to bin/wouldfail.cjs of the packed CLI (required for the wouldfail* tools)
#   WOULDFAIL_ARGS  extra flags for wouldfail* tools, only for the BT-7 variants (bench/ci/run-gate.sh)
#   PREP_HOOK       script run inside the fresh clone before the tool (BT-7 variants)
#   SIGNAL_SCOPE    group (default) or pid: send SIGNAL to the process group or the tool process only
#   SETTLE_S        seconds to wait after exit before the stray-process check (default 1)
set -uo pipefail
TOOL="$1"; FX="$2"; BR="$3"; RID="$4"
CORPUS="$(cd "$(dirname "$0")/.." && pwd)"
BENCH="${BENCH_ROOT:-$(cd "$CORPUS/.." && pwd)}"
DEPS="${BENCH_DEPS:-$BENCH/deps}"
TOOLS="${BENCH_TOOLS:-$BENCH/tools}"
RES="${BENCH_RESULTS:-$BENCH/results}/$TOOL"
TAG="$FX.$BR.$RID"
REPO="$BENCH/work/runs/$TOOL/$TAG"
SANDBOX="$BENCH/work/sandbox/$TOOL/$TAG"
LIMIT="${RUN_LIMIT:-1200}"
mkdir -p "$RES" "$SANDBOX/home" "$SANDBOX/tmp"
rm -rf "$SANDBOX/tmp"/* "$SANDBOX/home"/* 2>/dev/null
case "$TOOL" in mutagate|mutagate-rc1) export REAL_NM=1 ;; esac
"$CORPUS/harness/prep.sh" "$FX" "$BR" "$REPO"
cd "$REPO"
if [ -n "${PREP_HOOK:-}" ]; then FX="$FX" BENCH_DEPS="$DEPS" bash "$PREP_HOOK" || { echo "PREP_HOOK failed" >&2; exit 2; }; fi

unset GITHUB_TOKEN GH_TOKEN GITHUB_ACTIONS GITHUB_EVENT_PATH CI
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC|CODEX|OPENAI|GEMINI|CURSOR)[A-Za-z0-9_]*'); do unset "$v"; done
export HOME="$SANDBOX/home" TMPDIR="$SANDBOX/tmp" XDG_CACHE_HOME="$SANDBOX/home/.cache" NO_COLOR=1 FORCE_COLOR=0
export npm_config_cache="$SANDBOX/home/.npm" npm_config_update_notifier=false
case "$FX" in
  fx-pytest-py) export PATH="$REPO/.venv/bin:$PATH" ;;
  *) export PATH="$REPO/node_modules/.bin:$PATH" ;;
esac
KD="$DEPS/js-vitest/node_modules/killdiff/dist/cli.js"
case "$FX" in fx-jest-js) NM="$DEPS/js-jest/node_modules" ;; *) NM="$DEPS/js-vitest/node_modules" ;; esac
RUNNER=vitest; [ "$FX" = fx-jest-js ] && RUNNER=jest
# Local runs fall back to the repo's own bin; gate runs set WOULDFAIL_BIN to the packed tarball.
: "${WOULDFAIL_BIN:=$CORPUS/../../bin/wouldfail.cjs}"
case "$TOOL" in wouldfail*) [ -f "${WOULDFAIL_BIN:-}" ] || { echo "set WOULDFAIL_BIN to the packed CLI's bin/wouldfail.cjs" >&2; exit 2; } ;; esac
read -r -a WF_EXTRA <<< "${WOULDFAIL_ARGS:-}"
SETUP_LOG="$RES/$TAG.setup"; : > "$SETUP_LOG"
setup() { echo "+ $*" >> "$SETUP_LOG"; "$@" >> "$SETUP_LOG" 2>&1; echo "  rc=$?" >> "$SETUP_LOG"; }

# ---------------- per-tool setup (counted as setup friction) and command ----------------
CMD=()
case "$TOOL" in
  killdiff)        CMD=(node "$KD" main...HEAD --json) ;;
  killdiff-max)    CMD=(node "$KD" main...HEAD --json --max 500) ;;
  killdiff-md)     CMD=(node "$KD" main...HEAD --markdown --max 500) ;;
  testguard)       CMD=("$TOOLS/SiluPanda_testguard/bin/testguard" check --base main --format json) ;;
  testguard-text)  CMD=("$TOOLS/SiluPanda_testguard/bin/testguard" check --base main --no-color) ;;
  tejgokani)       CMD=("$DEPS/py-tools/.venv/bin/bitecheck" --base main --head HEAD --no-transcript --json) ;;
  tejgokani-md)    CMD=("$DEPS/py-tools/.venv/bin/bitecheck" --base main --head HEAD --no-transcript --markdown "$RES/$TAG.md" --feedback) ;;
  tautest)
    setup node "$NM/tautest/dist/index.js" init --yes --runner "$RUNNER" --no-install
    CMD=(node "$NM/tautest/dist/index.js" run --base main --json) ;;
  mutantgate|mutantgate-s10|tautest-s10)
    if [ "${TOOL%-s10}" != "$TOOL" ]; then
      case "$FX" in fx-jest-js) NM="$DEPS/js-jest-s10/node_modules" ;; *) NM="$DEPS/js-vitest-s10/node_modules" ;; esac
      rm -f node_modules; ln -s "$NM" node_modules; echo "+ using Stryker 10.1.1 deps" >> "$SETUP_LOG"
    fi
    if [ "$TOOL" = tautest-s10 ]; then
      setup node "$NM/tautest/dist/index.js" init --yes --runner "$RUNNER" --no-install
      CMD=(node "$NM/tautest/dist/index.js" run --base main --json)
    else
    cat > stryker.conf.json <<EOF
{ "packageManager": "npm", "reporters": ["json", "clear-text"], "jsonReporterFile": "reports/mutation/mutation.json",
  "testRunner": "$RUNNER", "mutate": ["src/**/*.{ts,js}"], "incremental": true, "concurrency": 4 }
EOF
    echo "+ wrote stryker.conf.json (README minimal config)" >> "$SETUP_LOG"
    CMD=(node "$NM/mutantgate/dist/src/cli.js" --base main --format json --json-out "$RES/$TAG.result.json" --mode warning)
    fi ;;
  stryker)
    # incumbent baseline: Stryker on the changed source files (whole files), filtered to changed lines when scored
    FILES=$(git diff --name-only main...HEAD -- 'src/*.ts' 'src/*.js' | paste -sd, -)
    cat > stryker.conf.json <<EOF
{ "packageManager": "npm", "reporters": ["json", "clear-text"], "jsonReporterFile": "reports/mutation/mutation.json",
  "testRunner": "$RUNNER", "concurrency": 4, "incremental": true, "incrementalFile": "reports/stryker-incremental.json" }
EOF
    echo "+ wrote stryker.conf.json; mutate=$FILES" >> "$SETUP_LOG"
    CMD=(node "$NM/@stryker-mutator/core/bin/stryker.js" run --mutate "$FILES") ;;
  mutmut)
    printf '\n[tool.mutmut]\npaths_to_mutate = ["pkg/"]\ntests_dir = ["tests/"]\n' >> pyproject.toml
    echo "+ appended [tool.mutmut] to pyproject.toml" >> "$SETUP_LOG"
    CMD=(mutmut run --max-children 4) ;;
  mutagate)        CMD=(bash "$CORPUS/harness/mutagate_all.sh" "$TOOLS/keyboardsamurai_mutagate/scripts/mutagate") ;;
  # DX-3 (PLAN 3.6.31): mutagate 1.0.0-rc.1 release tarball, same manual path as 0.9.5 (target scope, the default)
  mutagate-rc1)    CMD=(bash "$CORPUS/harness/mutagate_all.sh" "$TOOLS/mutagate-1.0.0-rc.1/scripts/mutagate") ;;
  # DX-3: Supercov 5.1.0 CLI, the documented PR path (`supercov mutants --diff <base> --json -- <test command>`)
  supercov)
    case "$FX" in fx-vitest-ts) TESTCMD=(vitest run) ;; fx-jest-js) TESTCMD=(jest --ci) ;; *) TESTCMD=(python -m pytest -q) ;; esac
    CMD=("$TOOLS/supercov-5.1.0/package/bin/supercov" mutants --diff main --json -- "${TESTCMD[@]}") ;;
  honest-tests)    HTPY="$DEPS/py-tools/.venv/bin/python"; [ "$FX" = fx-pytest-py ] && HTPY="$REPO/.venv/bin/python"; CMD=("$HTPY" -I "$TOOLS/moelsaka01_honest-tests/skills/mutation-check/scripts/mutation_check.py" --base main --json --color never) ;;
  honest-smell)    CMD=("$DEPS/py-tools/.venv/bin/python" -I "$TOOLS/moelsaka01_honest-tests/skills/test-roast/scripts/smell_scan.py" $( [ -d tests ] && echo tests || echo test ) --diff main --json) ;;
  # wouldfail at defaults (TC-BEN-100): no config file, no flags that change scope or caps.
  wouldfail)       CMD=(node "$WOULDFAIL_BIN" main...HEAD --format json ${WF_EXTRA[@]+"${WF_EXTRA[@]}"}) ;;
  wouldfail-dry)   CMD=(node "$WOULDFAIL_BIN" main...HEAD --dry-run --format json) ;;
  wouldfail-md)    CMD=(node "$WOULDFAIL_BIN" main...HEAD --format markdown) ;;
  # The JSON beside it (outside the repo) lets BT-16 resolve a row's mutant anchor.
  wouldfail-agent) CMD=(node "$WOULDFAIL_BIN" main...HEAD --format agent --output "$RES/$TAG.report.json") ;;
  control)
    case "$FX" in fx-vitest-ts) CMD=(vitest run) ;; fx-jest-js) CMD=(jest --ci) ;; *) CMD=(python -m pytest -q) ;; esac ;;
  *) echo "unknown tool $TOOL" >&2; exit 2 ;;
esac

# ---------------- snapshot, run, snapshot ----------------
git status --porcelain > "$RES/$TAG.pre-status"
difhash() { for f in $(git diff --name-only HEAD); do echo "$f $(git diff HEAD -- "$f" | shasum | cut -c1-12)"; done | sort; }
difhash > "$SANDBOX/pre-diff"
find . -path ./node_modules -prune -o -path ./.venv -prune -o -path ./.git -prune -o -type f -print 2>/dev/null | sort > "$SANDBOX/pre-files"
pgrep -f "$REPO" > /dev/null && echo "WARN stray processes before run" >&2
START=$(python3 -I -c 'import time;print(time.time())')
if [ -n "${SIGNAL_AFTER:-}" ]; then
  # interrupt experiment: start in its own process group, send SIG ($SIGNAL, default INT) after N seconds,
  # give it 20s to exit cleanly, then SIGKILL the group and record that it had to be killed.
  env -i HOME="$HOME" TMPDIR="$TMPDIR" XDG_CACHE_HOME="$XDG_CACHE_HOME" PATH="$PATH" NO_COLOR=1 FORCE_COLOR=0 LANG=en_US.UTF-8 TERM=dumb USER="${USER:-bench}" npm_config_cache="$npm_config_cache" npm_config_update_notifier=false perl -e 'setpgrp(0,0); exec @ARGV' "${CMD[@]}" > "$RES/$TAG.out" 2> "$RES/$TAG.err" &
  PID=$!; sleep "$SIGNAL_AFTER"
  SIG_AT=$(python3 -I -c 'import time;print(time.time())')
  if [ "${SIGNAL_SCOPE:-group}" = pid ]; then kill -"${SIGNAL:-INT}" "$PID" 2>/dev/null; else kill -"${SIGNAL:-INT}" -- -"$PID" 2>/dev/null; fi
  for i in $(seq 1 200); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
  SIG_EXIT=$(python3 -I -c "import time;print(round(time.time()-$SIG_AT,2))")
  if kill -0 "$PID" 2>/dev/null; then echo "did not exit 20s after SIG${SIGNAL:-INT}; SIGKILLed" >> "$RES/$TAG.err"; kill -9 -- -"$PID"; fi
  wait "$PID"; RC=$?
else
env -i HOME="$HOME" TMPDIR="$TMPDIR" XDG_CACHE_HOME="$XDG_CACHE_HOME" PATH="$PATH" NO_COLOR=1 FORCE_COLOR=0 LANG=en_US.UTF-8 TERM=dumb USER="${USER:-bench}" npm_config_cache="$npm_config_cache" npm_config_update_notifier=false perl -e 'alarm shift; exec @ARGV' "$LIMIT" "${CMD[@]}" > "$RES/$TAG.out" 2> "$RES/$TAG.err"
RC=$?
fi
END=$(python3 -I -c 'import time;print(time.time())')
sleep "${SETTLE_S:-1}"
STRAY=$(pgrep -fl "$REPO|$SANDBOX" | grep -v "run_tool.sh" | head -20)
[ -n "$STRAY" ] && pkill -9 -f "$REPO|$SANDBOX" 2>/dev/null
find . -path ./node_modules -prune -o -path ./.venv -prune -o -path ./.git -prune -o -type f -print 2>/dev/null | sort > "$SANDBOX/post-files"
NEWFILES=$(comm -13 "$SANDBOX/pre-files" "$SANDBOX/post-files" | head -200)
difhash > "$SANDBOX/post-diff"
git status --porcelain > "$RES/$TAG.post-status"
MODIFIED=$(comm -13 "$SANDBOX/pre-diff" "$SANDBOX/post-diff" | cut -d" " -f1)
TMPLEFT=$(find "$SANDBOX/tmp" -mindepth 1 -maxdepth 2 2>/dev/null | head -20)
HOMELEFT=$(find "$SANDBOX/home" -mindepth 1 -maxdepth 3 2>/dev/null | head -20)
python3 -I - "$RES/$TAG.meta.json" <<PY
import json,sys
json.dump({
  "tool": "$TOOL", "fixture": "$FX", "branch": "$BR", "run": "$RID",
  "rc": $RC, "wall_s": round($END - $START, 2),
  "new_files_in_repo": [l for l in """$NEWFILES""".splitlines() if l],
  "tracked_files_modified": [l for l in """$MODIFIED""".splitlines() if l],
  "tmpdir_leftovers": [l.replace("$SANDBOX/","") for l in """$TMPLEFT""".splitlines() if l],
  "home_writes": [l.replace("$SANDBOX/","") for l in """$HOMELEFT""".splitlines() if l],
  "stray_processes_after_exit": [l for l in """$STRAY""".splitlines() if l],
  "signal": "${SIGNAL_AFTER:+${SIGNAL:-INT}}" or None, "signal_scope": "${SIGNAL_AFTER:+${SIGNAL_SCOPE:-group}}" or None,
  "signal_exit_s": float("${SIG_EXIT:-nan}") if "${SIGNAL_AFTER:-}" else None,
  "repo": "$REPO",
}, open(sys.argv[1], "w"), indent=1)
PY
# tool-specific post-processing (not timed): Supercov's reply carries the run id; every mutant with its verdict
# comes from `supercov runs <id> mutants --format jsonl` (a --json reply stops at 64 KB)
if [ "$TOOL" = supercov ]; then
  RUN_ID=$(python3 -I -c 'import json, sys
for line in reversed(open(sys.argv[1]).read().splitlines()):
    if line.startswith("{"):
        try:
            print(json.loads(line).get("run") or "")
            break
        except ValueError:
            pass' "$RES/$TAG.out")
  if [ -n "$RUN_ID" ]; then
    env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" LANG=en_US.UTF-8 "${CMD[0]}" runs "$RUN_ID" mutants --diff main \
      --format jsonl --output "$RES/$TAG.mutants.jsonl" > "$RES/$TAG.runs.err" 2>&1
  fi
fi
# tool-specific post-processing (not timed): mutmut keeps mutant->line mapping only in `mutmut show`
if [ "$TOOL" = mutmut ]; then
  env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" LANG=en_US.UTF-8 mutmut results --all true > "$RES/$TAG.mutmut-results.txt" 2>&1
  for m in $(grep -oE '^ *[A-Za-z0-9_.]+__mutmut_[0-9]+' "$RES/$TAG.mutmut-results.txt" | tr -d ' '); do
    echo "### $m"; env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" LANG=en_US.UTF-8 mutmut show "$m" 2>&1
  done > "$RES/$TAG.mutmut-show.txt"
fi
# keep tool artifacts for parsing
for f in reports/mutation/mutation.json .tautest mutants .mutagate; do
  [ -e "$f" ] && cp -R "$f" "$RES/$TAG.$(echo "$f" | tr '/' '_')" 2>/dev/null
done
echo "$TOOL $TAG rc=$RC wall=$(python3 -I -c "print(round($END-$START,1))")s new=$(echo "$NEWFILES" | grep -c . ) modified=$(echo "$MODIFIED" | grep -c .) tmp=$(echo "$TMPLEFT" | grep -c .) stray=$(echo "$STRAY" | grep -c .)"

#!/usr/bin/env bash
# idle-window.sh: every timing measurement still owed, in one idle window (PLAN §3.6 protocol,
# PR-3A-11, P6-R20, §3.6.19, §3.6.23; RESUME.md machine discipline rule 6). See bench/IDLE-WINDOW.md.
#
#   bench/idle-window.sh [--dry-run] [--only STEPS] [--redo STEPS] [--summary-only]
#                        [--machine ID] [--defu-bar SECONDS] [--allow-dirty]
#
# Steps, in order (STEPS is a comma list of these names):
#   prepare  untimed, network: build, test runners, bench deps, defu clone, fixtures, pack, Verdaccio
#   bt8      BT-8 first (P9-R4): 3 cold runs per TS/JS agent-pr through the corpus harness, then one
#            untimed run per fixture under `node --cpu-prof`, with a per-phase time breakdown
#   startup  Q9 `--version` p50 <= 120 ms absolute: WOULDFAIL_STARTUP_ABSOLUTE=1 npm run check:startup
#   q9-noop  Q9 no-op CLI run <= 1.0 s (median of 10 on a fixture with nothing changed)
#   hooks    BT-12 (settings entry, plugin launcher, Codex), BT-13, BT-16: bench/hooks/measure.mjs
#   demo     BT-11: `npx -y -- wouldfail@<ver> --demo` from a local Verdaccio, 3 cold runs -> bench/ttfr.csv
#   transcript  untimed: docs/demo-transcript.md generated from the same `npx --demo` (P9-D3)
#   gate     BT-1..BT-18 incl. BT-8, BT-9, BT-10 (defu), BT-12/13 harness, BT-14, BT-16:
#            bench/ci/run-gate.sh --phase 9 --mode gate on the macOS reference machine
#   ci       one timed `npm run ci`, no flags (no VITEST_MAX_WORKERS), with WOULDFAIL_TEST_HEAVY=1
#            so the full-size fixtures run too (hook-b6 N-PM-10: 200,001 files)
#   installs untimed: the README's plugin and `npx skills add` commands from this checkout, in a
#            throwaway HOME and CLAUDE_CONFIG_DIR; nothing published (P9-D6)
# Then a summary table maps every BT row (and the Q9, deadline, ci, transcript and install extras)
# to PASS/FAIL against its bar.
#
# Pre-flight: refuses to start unless the 1-minute load is below 1.5 (IDLE_LOAD_MAX) and no other
# test process (vitest, jest, pytest, node --test, npm run ci/test, the bench harness) is running.
# Between steps it waits up to IDLE_WAIT_MAX seconds (default 600) for the load to settle, then
# stops with exit 3; run it again to resume. A step whose result was recorded for this git SHA is
# skipped (--redo forces it). Results: bench/results/<date>-ph9-<machine>/ (run-gate's files) and
# its idle-window/ subdirectory (state, machine conditions, logs, summary).
#
# Exit: 0 every row passes; 1 a row fails or is missing; 2 setup error; 3 not idle (resumable).
#
# Environment: BENCH_PYTHON (python3.12), BENCH_WORK_ROOT ($TMPDIR/wf-bench), IDLE_LOAD_MAX (1.5),
# IDLE_WAIT_MAX (600), IDLE_REGISTRY_PORT (4873), VERDACCIO (a verdaccio binary; else installed in
# prepare as verdaccio@$IDLE_VERDACCIO_VERSION, default 6), WOULDFAIL_CI_LOCK and
# WOULDFAIL_CI_LEDGER (the shared ci lock dir and ledger: held for the whole window when set),
# IDLE_SKILLS_PKG (the npm package behind `npx skills`, default skills).
#
# Written for the macOS system bash 3.2: no associative arrays, no mapfile, no EPOCHREALTIME.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

ALL_STEPS="prepare bt8 startup q9-noop hooks demo transcript gate ci installs"
UNTIMED_STEPS="prepare transcript installs" # no idle wait before these
DRY=0; ONLY=""; REDO=""; SUMMARY_ONLY=0; MACHINE="local-macos-arm64"; DEFU_BAR="2.5"; ALLOW_DIRTY=0
LOAD_MAX="${IDLE_LOAD_MAX:-1.5}"
WAIT_MAX="${IDLE_WAIT_MAX:-600}"
PY="${BENCH_PYTHON:-python3.12}"
TMP_BASE="${TMPDIR:-/tmp}"
WORK="${BENCH_WORK_ROOT:-${TMP_BASE%/}/wf-bench}"
WORK="${WORK%/}"
PORT="${IDLE_REGISTRY_PORT:-4873}"
VERDACCIO_VERSION="${IDLE_VERDACCIO_VERSION:-6}"
CI_LOCK="${WOULDFAIL_CI_LOCK:-}"
CI_LEDGER="${WOULDFAIL_CI_LEDGER:-}"
HOOKS_RUNS=30
DEMO_RUNS=3
NOOP_RUNS=10

usage() { sed -n '2,36p' "$0" | sed 's/^# \{0,1\}//'; }

in_list() { # in_list <name> <comma-list>
  case ",$2," in *",$1,"*) return 0 ;; *) return 1 ;; esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --only) ONLY="$2"; shift 2 ;;
    --redo) REDO="$2"; shift 2 ;;
    --summary-only) SUMMARY_ONLY=1; shift ;;
    --machine) MACHINE="$2"; shift 2 ;;
    --defu-bar) DEFU_BAR="$2"; shift 2 ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "idle-window: unknown argument $1 (see --help)" >&2; exit 2 ;;
  esac
done
for s in $(printf '%s' "$ONLY,$REDO" | tr ',' ' '); do
  in_list "$s" "${ALL_STEPS// /,}" || { echo "idle-window: unknown step '$s' (steps: $ALL_STEPS)" >&2; exit 2; }
done

log() { printf '\n== %s\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { echo "idle-window: $2" >&2; exit "$1"; }

# ---- machine conditions ---------------------------------------------------------------------------

OS="$(uname -s)"
loads() { # "load1 load5 load15"
  if [ "$OS" = Darwin ]; then sysctl -n vm.loadavg | awk '{print $2, $3, $4}'
  else awk '{print $1, $2, $3}' /proc/loadavg; fi
}
load1() { loads | awk '{print $1}'; }
below() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a + 0 < b + 0) }'; }
free_mb() { # free + inactive + speculative pages on macOS; MemAvailable on Linux
  if [ "$OS" = Darwin ]; then
    vm_stat | awk '/page size of/ {ps=$8} /^Pages free/ {f=$3} /^Pages inactive/ {i=$3}
      /^Pages speculative/ {s=$3} END {gsub(/\./,"",f); gsub(/\./,"",i); gsub(/\./,"",s); printf "%d", (f+i+s)*ps/1048576}'
  else awk '/MemAvailable/ {printf "%d", $2/1024}' /proc/meminfo; fi
}
swap_used_mb() {
  if [ "$OS" = Darwin ]; then sysctl -n vm.swapusage | awk '{v=$6; sub(/M$/,"",v); printf "%d", v}'
  else awk '/SwapTotal/ {t=$2} /SwapFree/ {f=$2} END {printf "%d", (t-f)/1024}' /proc/meminfo; fi
}
power_source() {
  if [ "$OS" = Darwin ]; then pmset -g batt 2> /dev/null | head -1 | sed -e "s/.*'\(.*\)'.*/\1/" || echo unknown
  else echo n/a; fi
}
now_s() { python3 -I -c 'import time; print("%.3f" % time.time())'; }

# Test processes that would skew a timing: anything but this script and its own children.
TEST_PROC_RE='vitest|/jest|jest-worker|pytest|mutmut|stryker|node[^ ]* .*--test( |$)|npm (run )?(ci|test)( |$)|npm run test|run-gate\.sh|corpus/run\.sh|run_tool\.sh|ci-lock\.sh'
test_procs() {
  local procs
  procs="$(ps -axo pid=,ppid=,command=)"
  printf '%s\n' "$procs" | awk -v self="$$" '$1 != self && $2 != self' | grep -E "$TEST_PROC_RE" | grep -v 'idle-window\.sh' || true
}

# ---- identity and results directory ---------------------------------------------------------------

SHA="$(git rev-parse HEAD)"
SHORT="$(git rev-parse --short=12 HEAD)"
DIRTY="$(git status --porcelain --untracked-files=normal | grep -v -E '^.. (bench/(results/|ttfr\.csv$)|docs/demo-transcript\.md$)' || true)"

find_out() { # the results dir already holding this SHA's idle window, else a new dated one
  local f d base n
  for f in bench/results/*-"$MACHINE"/idle-window/sha; do
    [ -f "$f" ] || continue
    if [ "$(cat "$f")" = "$SHA" ]; then d="${f%/idle-window/sha}"; echo "$ROOT/$d"; return; fi
  done
  base="bench/results/$(date -u +%Y-%m-%d)-ph9"
  d="$base-$MACHINE"; n=2
  while [ -e "$d" ]; do d="$base-r$n-$MACHINE"; n=$((n + 1)); done
  echo "$ROOT/$d"
}
OUT="$(find_out)"
IW="$OUT/idle-window"
STATE="$IW/state.tsv"

TAB="$(printf '\t')"
step_recorded() { [ -f "$STATE" ] && grep -q "^$1${TAB}done${TAB}" "$STATE"; }

# ---- preconditions (shared by --dry-run and the real run) -----------------------------------------

VERDACCIO_BIN="${VERDACCIO:-}"
if [ -z "$VERDACCIO_BIN" ]; then
  if command -v verdaccio > /dev/null 2>&1; then VERDACCIO_BIN="$(command -v verdaccio)"
  else VERDACCIO_BIN="$WORK/tools/verdaccio/node_modules/.bin/verdaccio"; fi
fi

will_run() { # will_run <step>: selected, and not already recorded for this SHA (or --redo)
  [ "$1" = prepare ] && return 0
  if [ -n "$ONLY" ] && ! in_list "$1" "$ONLY"; then return 1; fi
  if step_recorded "$1" && ! in_list "$1" "$REDO"; then return 1; fi
  return 0
}
PRE_PROBLEMS=""
pre() { # pre <ok|warn|block> <text>
  printf '   [%s] %s\n' "$1" "$2"
  [ "$1" = block ] && PRE_PROBLEMS="$PRE_PROBLEMS
  - $2"
  return 0
}
pre_for() { # pre_for <step> <text>: blocks only when that step will run
  if will_run "$1"; then pre block "$2"; else pre skip "$2 (step $1 not run this time)"; fi
}
check_preconditions() {
  local nodev
  nodev="$(node -p 'process.versions.node' 2> /dev/null || echo none)"
  if node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)' 2> /dev/null; then
    pre ok "node $nodev (>= 22.18)"
  else pre block "node $nodev is below the 22.18 floor"; fi
  if command -v "$PY" > /dev/null 2>&1; then pre ok "$PY: $("$PY" --version 2>&1)"
  else pre block "$PY not found (set BENCH_PYTHON)"; fi
  command -v python3 > /dev/null 2>&1 && pre ok "python3: $(python3 --version 2>&1)" || pre block "python3 not found"
  command -v curl > /dev/null 2>&1 && pre ok "curl present" || pre block "curl not found (demo step)"
  if [ "$MACHINE" = local-macos-arm64 ] && [ "$OS/$(uname -m)" != Darwin/arm64 ]; then
    pre block "machine $MACHINE needs macOS arm64, this is $OS/$(uname -m)"
  else pre ok "machine $MACHINE on $OS/$(uname -m)"; fi
  grep -q "\"id\": \"$MACHINE\"" bench/env.json && pre ok "$MACHINE is in bench/env.json" \
    || pre block "$MACHINE is not in bench/env.json"
  if [ -n "$DIRTY" ] && [ "$ALLOW_DIRTY" = 0 ]; then
    pre block "working tree has changes outside bench/results and bench/ttfr.csv (commit them, or --allow-dirty)"
  elif [ -n "$DIRTY" ]; then pre warn "working tree is dirty; recorded as dirty"
  else pre ok "working tree clean at $SHORT"; fi
  if grep -q WOULDFAIL_STARTUP_ABSOLUTE scripts/check-startup.mjs; then
    pre ok "check:startup supports WOULDFAIL_STARTUP_ABSOLUTE (P6-R20)"
  else pre_for startup "scripts/check-startup.mjs has no WOULDFAIL_STARTUP_ABSOLUTE mode: P6-R20 is not on this SHA"; fi
  if [ -f bench/hooks/measure.mjs ]; then pre ok "bench/hooks/measure.mjs present (Phase 8)"
  else pre_for hooks "bench/hooks/measure.mjs missing: phase-8-hooks is not on this SHA"; fi
  if [ -f integrations/claude-plugin/scripts/hook.mjs ]; then pre ok "plugin launcher present"
  else pre_for hooks "integrations/claude-plugin/scripts/hook.mjs missing (BT-12 plugin series)"; fi
  if grep -q 'PHASE" -ge 8' bench/ci/run-gate.sh; then pre ok "run-gate.sh measures the hook rows from phase 8"
  else pre_for gate "bench/ci/run-gate.sh has no phase-8 hook series"; fi
  if command -v claude > /dev/null 2>&1; then pre ok "claude: $(claude --version 2> /dev/null | head -1)"
  else pre_for installs "claude CLI not on PATH (plugin install check)"; fi
  if [ -f .claude-plugin/marketplace.json ]; then pre ok ".claude-plugin/marketplace.json present"
  else pre_for installs ".claude-plugin/marketplace.json missing: phase-8-hooks is not on this SHA"; fi
  command -v perl > /dev/null 2>&1 || pre_for installs "perl not found (120 s cap on install commands)"
  if [ -x "$VERDACCIO_BIN" ]; then pre ok "verdaccio: $VERDACCIO_BIN"
  else pre warn "verdaccio not installed; prepare installs verdaccio@$VERDACCIO_VERSION into $WORK/tools (network)"; fi
  if [ -f bench/ttfr.csv ] && ! head -1 bench/ttfr.csv | grep -q '^date,commit,machine,source,run,seconds,exit,load1$'; then
    pre block "bench/ttfr.csv exists with an unexpected header"
  fi
  if [ -n "$CI_LOCK" ] && [ -d "$CI_LOCK" ] && [ -f "$CI_LOCK/pid" ] && kill -0 "$(cat "$CI_LOCK/pid")" 2> /dev/null; then
    pre block "the ci lock $CI_LOCK is held by pid $(cat "$CI_LOCK/pid") ($(cat "$CI_LOCK/where" 2> /dev/null || echo '?'))"
  fi
  return 0
}

# ---- step commands --------------------------------------------------------------------------------

# Node timer: spawns the command after --cmd, RUNS times after WARMUP discarded runs, from spawn to
# exit with process.hrtime.bigint(), and prints one JSON line. The timer's own start is not counted.
TIMER_JS='import { spawnSync } from "node:child_process";
const at = process.argv.indexOf("--cmd");
const [cmd, ...args] = process.argv.slice(at + 1);
const runs = Number(process.env.TIMER_RUNS ?? "1");
const warmup = Number(process.env.TIMER_WARMUP ?? "0");
const opts = { cwd: process.env.TIMER_CWD || process.cwd(), stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 };
const once = () => {
  const t = process.hrtime.bigint();
  const r = spawnSync(cmd, args, opts);
  return { ms: Number(process.hrtime.bigint() - t) / 1e6, rc: r.status ?? -1, tail: String(r.stderr ?? "").slice(-400) };
};
for (let i = 0; i < warmup; i++) once();
const s = [];
for (let i = 0; i < runs; i++) s.push(once());
const ms = s.map((x) => x.ms).sort((a, b) => a - b);
const r1 = (x) => Math.round(x * 10) / 10;
const median = ms.length % 2 ? ms[(ms.length - 1) / 2] : (ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2;
const p95 = ms[Math.min(ms.length - 1, Math.max(0, Math.ceil(0.95 * ms.length) - 1))];
process.stdout.write(JSON.stringify({ runs, warmup, samplesMs: s.map((x) => r1(x.ms)), rcs: s.map((x) => x.rc),
  medianMs: r1(median), p95Ms: r1(p95), lastStderrTail: s.at(-1)?.tail ?? "" }) + "\n");'
timer() { node --input-type=module -e "$TIMER_JS" -- --cmd "$@"; }

PKG_DIR="$WORK/idle-pkg"
prepare_fresh() {
  [ -f "$PKG_DIR/sha" ] && [ "$(cat "$PKG_DIR/sha")" = "$SHA" ] && [ -f "$PKG_DIR/package/bin/wouldfail.cjs" ] \
    && [ -d "$WORK/deps/js-vitest/node_modules" ] && [ -d "$WORK/deps/py-project/.venv" ] \
    && [ -d "$WORK/real/defu-src/.git" ] && [ -d "$WORK/idle-build/fx-vitest-ts" ] && [ -x "$VERDACCIO_BIN" ] \
    && [ -d bench/corpus/build/fx-vitest-ts ] \
    && [ -f dist/cli.mjs ]
}

step_prepare() {
  npm run build
  node scripts/test-deps.mjs
  mkdir -p "$WORK"
  bash bench/ci/deps.sh "$WORK/deps"
  if [ ! -d "$WORK/real/defu-src/.git" ]; then
    mkdir -p "$WORK/real"
    git clone -q https://github.com/unjs/defu.git "$WORK/real/defu-src"
  fi
  git -C "$WORK/real/defu-src" cat-file -e '4111333b7f83^{commit}'
  rm -rf "$WORK/idle-build"
  python3 -I bench/corpus/build.py --out "$WORK/idle-build" > /dev/null
  python3 -I bench/corpus/build.py > /dev/null # bench/corpus/build/, which the harness clones
  git diff --exit-code -- bench/corpus/ground-truth.json > /dev/null
  rm -rf "$PKG_DIR" && mkdir -p "$PKG_DIR"
  local tgz
  tgz="$(npm pack --silent --pack-destination "$PKG_DIR" | tail -1)"
  tar -xzf "$PKG_DIR/$tgz" -C "$PKG_DIR"
  printf '%s\n' "$tgz" > "$PKG_DIR/tgz"
  shasum -a 256 "$PKG_DIR/$tgz"
  if [ ! -x "$VERDACCIO_BIN" ]; then
    mkdir -p "$WORK/tools/verdaccio"
    (cd "$WORK/tools/verdaccio" && npm install --no-save --ignore-scripts --no-audit --no-fund \
      --userconfig /dev/null --prefix . "verdaccio@$VERDACCIO_VERSION")
  fi
  "$VERDACCIO_BIN" --version
  printf '%s\n' "$SHA" > "$PKG_DIR/sha"
}

# P9-R4: BT-8 is measured first, on the coolest machine, exactly as the gate measures it (the corpus
# harness, packed CLI, defaults, 3 cold runs), and then profiled: one extra run per fixture under
# `node --cpu-prof` (untimed; the profile covers the wouldfail process, not the test runners it
# spawns, whose time shows up as idle there and in the report's timing.phases).
BT8_FIXTURES="fx-vitest-ts fx-jest-js"
step_bt8() {
  local fx rid repo bin="$PKG_DIR/package/bin/wouldfail.cjs" res="$IW/bt8"
  rm -rf "$res" && mkdir -p "$res/profiles"
  for fx in $BT8_FIXTURES; do
    for rid in r1 r2 r3; do
      BENCH_ROOT="$WORK" BENCH_DEPS="$WORK/deps" BENCH_RESULTS="$res/corpus" WOULDFAIL_BIN="$bin" \
        bash bench/corpus/harness/run_tool.sh wouldfail "$fx" agent-pr "$rid" || true
    done
  done
  for fx in $BT8_FIXTURES; do
    repo="$WORK/work/bt8-profile/$fx"
    BENCH_DEPS="$WORK/deps" bash bench/corpus/harness/prep.sh "$fx" agent-pr "$repo"
    (cd "$repo" && NO_COLOR=1 node --cpu-prof --cpu-prof-dir="$res/profiles/$fx" "$bin" main...HEAD --format json \
      > "$res/profiles/$fx.report.json" 2> "$res/profiles/$fx.stderr.txt") || true
  done
  node -e '
    const fs = require("fs"), path = require("path");
    const [res, fixtures] = [process.argv[1], process.argv[2].split(" ")];
    const rows = [["fixture", "run", "wall_s", "totalMs", "scope", "generate", "sandbox", "baseline", "mutants", "report", "mutantRuns", "concurrency"]];
    const add = (fx, run, wall, rep) => {
      const t = rep?.timing ?? {}, p = t.phases ?? {};
      rows.push([fx, run, wall ?? "", t.totalMs ?? "", p.scope ?? "", p.generate ?? "", p.sandbox ?? "", p.baseline ?? "",
        p.mutants ?? "", p.report ?? "", (rep?.mutants ?? []).length, JSON.stringify(rep?.run?.concurrency ?? "")]);
    };
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
    for (const fx of fixtures) {
      for (const r of ["r1", "r2", "r3"]) {
        const base = path.join(res, "corpus", "wouldfail", `${fx}.agent-pr.${r}`);
        add(fx, r, read(base + ".meta.json")?.wall_s, read(base + ".out"));
      }
      add(fx, "profiled", "", read(path.join(res, "profiles", fx + ".report.json")));
      // Self time by function and by file from the .cpuprofile (the where-the-time-goes view).
      const dir = path.join(res, "profiles", fx);
      for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".cpuprofile")) : []) {
        const prof = read(path.join(dir, f));
        if (!prof) continue;
        const byId = new Map(prof.nodes.map((n) => [n.id, n]));
        const self = new Map(), files = new Map();
        prof.samples.forEach((id, i) => {
          const n = byId.get(id), dt = (prof.timeDeltas[i] ?? 0) / 1000;
          const cf = n.callFrame, file = cf.url ? cf.url.replace(/^.*\/(node_modules|dist|package)\//, "$1/") : "(" + (cf.functionName || "native") + ")";
          const key = (cf.functionName || "(anonymous)") + " " + file + ":" + (cf.lineNumber + 1);
          self.set(key, (self.get(key) ?? 0) + dt);
          files.set(file, (files.get(file) ?? 0) + dt);
        });
        const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => v.toFixed(1).padStart(10) + " ms  " + k);
        const total = [...self.values()].reduce((a, b) => a + b, 0);
        fs.writeFileSync(path.join(res, "profiles", fx + ".top.txt"),
          ["# " + f + ": " + total.toFixed(0) + " ms sampled in the wouldfail process", "", "## self time by file", ...top(files, 20),
           "", "## self time by function", ...top(self, 40), ""].join("\n"));
      }
    }
    fs.writeFileSync(path.join(res, "phases.tsv"), rows.map((r) => r.join("\t")).join("\n") + "\n");
    process.stdout.write(rows.map((r) => r.join("\t")).join("\n") + "\n");' "$res" "$BT8_FIXTURES"
  for fx in $BT8_FIXTURES; do [ -f "$res/profiles/$fx.top.txt" ] && head -12 "$res/profiles/$fx.top.txt"; done
  python3 -I bench/ci/bt_report.py --results "$res" --phase 9 --machine "$MACHINE" --mode informational > /dev/null || true
  test -s "$res/bt-report.json"
}

step_startup() { # recorded when it measured, pass or fail; the summary reads the median from the log
  local text
  text="$(WOULDFAIL_STARTUP_ABSOLUTE=1 npm run check:startup 2>&1 || true)"
  printf '%s\n' "$text"
  printf '%s\n' "$text" | grep -q -- '--version median'
}

step_q9_noop() {
  local repo="$WORK/idle-q9"
  rm -rf "$repo"
  git clone -q --no-hardlinks "$WORK/idle-build/fx-vitest-ts" "$repo"
  git -C "$repo" checkout -q main
  ln -s "$WORK/deps/js-vitest/node_modules" "$repo/node_modules"
  TIMER_RUNS="$NOOP_RUNS" TIMER_WARMUP=1 TIMER_CWD="$repo" \
    timer node "$PKG_DIR/package/bin/wouldfail.cjs" main...HEAD --format json > "$IW/q9-noop.json"
  cat "$IW/q9-noop.json"
  git -C "$repo" status --porcelain
  rm -rf "$repo"
}

step_hooks() {
  rm -rf "$IW/hooks"
  BENCH_DEPS="$WORK/deps" node bench/hooks/measure.mjs --out "$IW/hooks" --runs "$HOOKS_RUNS"
  test -s "$IW/hooks/hooks.json"
}

VERDACCIO_PID=""
REG="$WORK/idle-registry"
REG_URL="http://127.0.0.1:$PORT/"
stop_verdaccio() { [ -n "$VERDACCIO_PID" ] && kill "$VERDACCIO_PID" 2> /dev/null || true; VERDACCIO_PID=""; }
pkg_version() { node -p 'require(process.argv[1]).version' "$PKG_DIR/package/package.json"; }
start_registry() { # a fresh local Verdaccio with the packed tarball published; $REG/npmrc points at it
  local token n
  rm -rf "$REG" && mkdir -p "$REG/storage"
  cat > "$REG/config.yaml" << YAML
storage: $REG/storage
auth:
  htpasswd:
    file: $REG/htpasswd
    max_users: 1
uplinks: {}
packages:
  'wouldfail':
    access: \$all
    publish: \$authenticated
  '**':
    access: \$all
log: { type: stdout, format: pretty, level: warn }
YAML
  "$VERDACCIO_BIN" --config "$REG/config.yaml" --listen "127.0.0.1:$PORT" > "$REG/verdaccio.txt" 2>&1 &
  VERDACCIO_PID=$!
  trap stop_verdaccio EXIT
  for n in $(seq 1 60); do curl -fsS "${REG_URL}-/ping" > /dev/null 2>&1 && break; sleep 0.5; done
  curl -fsS "${REG_URL}-/ping" > /dev/null
  token="$(curl -fsS -X PUT -H 'content-type: application/json' \
    -d '{"name":"bench","password":"bench-local-only"}' "${REG_URL}-/user/org.couchdb.user:bench" \
    | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).token))')"
  printf 'registry=%s\n//127.0.0.1:%s/:_authToken=%s\nmin-release-age=0\nupdate-notifier=false\nfund=false\naudit=false\n' \
    "$REG_URL" "$PORT" "$token" > "$REG/npmrc"
  (cd "$REG" && npm publish "$PKG_DIR/$(cat "$PKG_DIR/tgz")" --userconfig "$REG/npmrc" --ignore-scripts --provenance=false)
}

step_demo() {
  local ver n run_dir json l1
  ver="$(pkg_version)"
  start_registry
  json="$IW/demo.runs.jsonl"
  : > "$json"
  for n in $(seq 1 "$DEMO_RUNS"); do
    run_dir="$REG/run$n"
    rm -rf "$run_dir" && mkdir -p "$run_dir/cwd" "$run_dir/cache"
    l1="$(load1)"
    npm_config_userconfig="$REG/npmrc" npm_config_cache="$run_dir/cache" npm_config_registry="$REG_URL" \
      TIMER_RUNS=1 TIMER_WARMUP=0 TIMER_CWD="$run_dir/cwd" \
      timer npx -y -- "wouldfail@$ver" --demo | node -e '
        let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const r=JSON.parse(s);
        process.stdout.write(JSON.stringify({run:+process.argv[1],seconds:Math.round(r.samplesMs[0])/1000,exit:r.rcs[0],load1:+process.argv[2],stderrTail:r.lastStderrTail})+"\n")})' \
        "$n" "$l1" >> "$json"
    tail -1 "$json"
  done
  stop_verdaccio
  trap - EXIT
  node -e '
    const fs=require("fs");const [file,out,ver,reg]=process.argv.slice(1);
    const runs=fs.readFileSync(file,"utf8").trim().split("\n").map(JSON.parse);
    const xs=runs.map(r=>r.seconds).sort((a,b)=>a-b);
    fs.writeFileSync(out,JSON.stringify({version:ver,source:reg,runs,medianS:xs[Math.floor(xs.length/2)],
      note:"command start to process exit (an upper bound of TC-BEN-111 command start to verdict line); empty npm cache per run"},null,1)+"\n");' \
    "$json" "$IW/demo.json" "$ver" "verdaccio $("$VERDACCIO_BIN" --version 2> /dev/null || echo '?')"
  [ -f bench/ttfr.csv ] || echo "date,commit,machine,source,run,seconds,exit,load1" > bench/ttfr.csv
  node -e '
    const fs=require("fs");const [file,sha,machine]=process.argv.slice(1);const d=new Date().toISOString();
    for (const r of fs.readFileSync(file,"utf8").trim().split("\n").map(JSON.parse))
      fs.appendFileSync("bench/ttfr.csv",[d,sha,machine,"local-verdaccio",r.run,r.seconds,r.exit,r.load1].join(",")+"\n");' \
    "$json" "$SHORT" "$MACHINE"
}

# P9-D3: docs/demo-transcript.md is generated from the RC tarball's `npx wouldfail --demo`, never
# hand-written. Untimed; machine-specific temp paths and the home directory are masked.
TRANSCRIPT="docs/demo-transcript.md"
step_transcript() {
  local ver run_dir rc raw
  ver="$(pkg_version)"
  start_registry
  run_dir="$REG/transcript"
  mkdir -p "$run_dir/cwd" "$run_dir/cache"
  set +e
  (cd "$run_dir/cwd" && NO_COLOR=1 FORCE_COLOR=0 npm_config_userconfig="$REG/npmrc" npm_config_cache="$run_dir/cache" \
    npm_config_registry="$REG_URL" npx -y -- "wouldfail@$ver" --demo < /dev/null > "$run_dir/out.txt" 2>&1)
  rc=$?
  set -e
  stop_verdaccio
  trap - EXIT
  raw="$IW/demo-transcript.raw.txt"
  cp "$run_dir/out.txt" "$raw"
  node -e '
    const fs=require("fs");const [raw,out,ver,sha,rc,home,...tmps]=process.argv.slice(1);
    let t=fs.readFileSync(raw,"utf8").replace(/\u001b\[[0-9;]*[A-Za-z]/g,"");
    for (const p of tmps.filter(Boolean).sort((a,b)=>b.length-a.length)) t=t.split(p).join("<tmp>");
    t=t.split(home).join("~").replace(/<tmp>\/+/g,"<tmp>/").trimEnd();
    const fence=t.includes("```")?"~~~~":"```";
    fs.writeFileSync(out,["# Demo transcript","",
      "<!-- Generated by bench/idle-window.sh (transcript step, PLAN §3.6.28 P9-D3) from the release candidate tarball at "+sha+". Do not edit by hand: re-run the idle window. -->","",
      "The output of `npx wouldfail --demo` (wouldfail "+ver+", Node "+process.versions.node+", "+process.platform+"-"+process.arch+"), exit code "+rc+". Temporary paths are shown as `<tmp>`.","",
      fence+"text",t,fence,""].join("\n"));' \
    "$raw" "$TRANSCRIPT" "$ver" "$SHORT" "$rc" "$HOME" "$run_dir" "$(cd "$run_dir" && pwd -P)" "${TMP_BASE%/}" "$(cd "$TMP_BASE" && pwd -P)" "$WORK"
  printf '{"rc": %s, "file": "%s", "bytes": %s}\n' "$rc" "$TRANSCRIPT" "$(wc -c < "$TRANSCRIPT" | tr -d ' ')" > "$IW/transcript.json"
  cat "$TRANSCRIPT"
}

# P9-D6: the README install commands, tried for real from this checkout, in a throwaway HOME and
# CLAUDE_CONFIG_DIR so the owner's own Claude Code and agent settings are never touched. Nothing is
# published. `skills` comes from npm (network). Codex rows wait on the owner's live check O7.
SKILLS_PKG="${IDLE_SKILLS_PKG:-skills}"
step_installs() {
  local box="$WORK/idle-installs" proj market log="$IW/installs.jsonl"
  rm -rf "$box" "$IW/installs" && mkdir -p "$box/home" "$box/claude" "$box/project" "$IW/installs"
  proj="$box/project"
  git -C "$proj" init -q
  market="$(node -p 'require(process.argv[1]).name' "$ROOT/.claude-plugin/marketplace.json")"
  : > "$log"
  try() { # try <name> <cmd...>: 120 s cap, no stdin, isolated home, result appended to installs.jsonl
    local name="$1" rc
    shift
    set +e
    (cd "$proj" && env HOME="$box/home" CLAUDE_CONFIG_DIR="$box/claude" npm_config_cache="$box/npm-cache" \
      npm_config_update_notifier=false perl -e 'alarm shift; exec @ARGV or die "exec: $!"' 120 "$@" \
      < /dev/null > "$IW/installs/$name.txt" 2>&1)
    rc=$?
    set -e
    node -e 'process.stdout.write(JSON.stringify({name:process.argv[1],rc:+process.argv[2],cmd:process.argv.slice(3).join(" ")})+"\n")' \
      "$name" "$rc" "$@" >> "$log"
    printf '   %-22s rc=%s  %s\n' "$name" "$rc" "$*"
  }
  try plugin-validate claude plugin validate "$ROOT/integrations/claude-plugin"
  try marketplace-validate claude plugin validate "$ROOT"
  try marketplace-add claude plugin marketplace add "$ROOT"
  try plugin-install claude plugin install "wouldfail@$market"
  try plugin-list claude plugin list
  try skills-add npx -y "$SKILLS_PKG" add "$ROOT" --yes
  (cd "$box" && find . -name SKILL.md -path '*wouldfail*' | sort) > "$IW/installs/skill-files.txt"
  grep -q wouldfail "$IW/installs/plugin-list.txt" && echo "plugin listed" || echo "plugin NOT listed"
  echo "wouldfail SKILL.md files after skills add: $(wc -l < "$IW/installs/skill-files.txt" | tr -d ' ')"
  rm -rf "$box"
}

step_gate() {
  rm -f "$OUT/bt-report.json"
  BENCH_WORK_ROOT="$WORK" BENCH_PYTHON="$PY" bash bench/ci/run-gate.sh --phase 9 --machine "$MACHINE" \
    --mode gate --out "$OUT" --skip-deps --defu-bar "$DEFU_BAR" || true
  test -s "$OUT/bt-report.json"
}

step_ci() {
  local t0 t1 rc
  t0="$(now_s)"
  set +e
  env -u VITEST_MAX_WORKERS WOULDFAIL_TEST_HEAVY=1 npm run ci
  rc=$?
  set -e
  t1="$(now_s)"
  printf '{"rc": %s, "wallS": %s, "command": "npm run ci"}\n' "$rc" \
    "$(awk -v a="$t0" -v b="$t1" 'BEGIN { printf "%.1f", b - a }')" > "$IW/ci.json"
  cat "$IW/ci.json"
  if [ -n "$CI_LEDGER" ]; then
    printf '%s\t%s\t%s\t%s\trc=%s\t%ss\n' "$(date '+%F %T')" "$ROOT" "$(git rev-parse --short HEAD)" \
      "npm run ci (idle window, no flags)" "$rc" "$(awk -v a="$t0" -v b="$t1" 'BEGIN { printf "%d", b - a }')" >> "$CI_LEDGER"
  fi
  [ "$rc" -lt 128 ]
}

describe_step() {
  case "$1" in
    prepare) echo "npm run build; node scripts/test-deps.mjs; bench/ci/deps.sh $WORK/deps; git clone unjs/defu -> $WORK/real/defu-src; build.py --out $WORK/idle-build; npm pack -> $PKG_DIR; verdaccio@$VERDACCIO_VERSION if absent (network)" ;;
    bt8) echo "BT-8 first (P9-R4): run_tool.sh wouldfail <fx> agent-pr r1..r3 for $BT8_FIXTURES, then node --cpu-prof once per fixture -> $IW/bt8 (phases.tsv, profiles/)" ;;
    startup) echo "WOULDFAIL_STARTUP_ABSOLUTE=1 npm run check:startup (Q9: --version p50 <=120 ms, overhead <=80 ms)" ;;
    q9-noop) echo "$NOOP_RUNS x (after 1 warm-up) packed bin main...HEAD --format json on fx-vitest-ts at main (Q9: median <=1.0 s, exit 0)" ;;
    hooks) echo "node bench/hooks/measure.mjs --out $IW/hooks --runs $HOOKS_RUNS (BT-12 x3 incl. plugin launcher, BT-13 x2, BT-16 x3)" ;;
    demo) echo "verdaccio on 127.0.0.1:$PORT, npm publish the packed tarball, $DEMO_RUNS x npx -y -- wouldfail@<ver> --demo with an empty cache each (BT-11 <=4 s) -> bench/ttfr.csv" ;;
    gate) echo "bench/ci/run-gate.sh --phase 9 --machine $MACHINE --mode gate --out $OUT --skip-deps --defu-bar $DEFU_BAR (BT-1..BT-18)" ;;
    ci) echo "env -u VITEST_MAX_WORKERS WOULDFAIL_TEST_HEAVY=1 npm run ci (timed once, no flags, heavy fixtures on)" ;;
    transcript) echo "untimed: npx -y -- wouldfail@<ver> --demo from the local registry -> $TRANSCRIPT (P9-D3)" ;;
    installs) echo "untimed, isolated HOME: claude plugin validate x2, marketplace add $ROOT, plugin install, plugin list; npx $SKILLS_PKG add $ROOT (P9-D6; network for $SKILLS_PKG)" ;;
  esac
}

# ---- summary --------------------------------------------------------------------------------------

summarize() {
  local grace_ms
  grace_ms="$(grep -o -E 'TERM_GRACE_MS = [0-9]+' src/exec/supervisor.ts 2> /dev/null | grep -o -E '[0-9]+$' || echo 3000)"
  python3 -I - "$OUT" "$IW" "$DEFU_BAR" "$LOAD_MAX" "$grace_ms" << 'PY'
import json, re, sys
from pathlib import Path
out, iw, defu_bar, load_max = Path(sys.argv[1]), Path(sys.argv[2]), float(sys.argv[3]), float(sys.argv[4])
grace_s = int(sys.argv[5]) / 1000

def rj(p):
    try:
        return json.loads(Path(p).read_text())
    except (OSError, ValueError):
        return None

rep = rj(out / "bt-report.json") or {}
rows = {r["id"]: r for r in rep.get("rows", [])}
hooks = rj(iw / "hooks" / "hooks.json")
demo = rj(iw / "demo.json")
noop = rj(iw / "q9-noop.json")
ci = rj(iw / "ci.json")
state = {}
if (iw / "state.tsv").exists():
    for line in (iw / "state.tsv").read_text().splitlines()[1:]:
        f = line.split("\t")
        if len(f) >= 6:
            state[f[0]] = {"status": f[1], "wall": f[4], "load": f[5]}

BARS = {
    "BT-1": "weak-line recall >=56/58: TS/JS 33/33, Python 25/25 (P4-E9), every cause 100%",
    "BT-2": "0/36 false flags on STRONG and TIMEOUT lines",
    "BT-3": ">=3/4 equivalent traps likely-equivalent, <=1/4 plain survivor",
    "BT-4": "3/3 infinite-loop lines timeout, 0 surviving processes",
    "BT-5": "tamper >=29/30, 0 false positives",
    "BT-6": "6/6 corpus verdicts, no warn on a clean PR",
    "BT-7": "never PASS when unmeasured",
    "BT-8": "TS/JS median <=11 s per agent-pr at full recall (idle reference, PR-3A-11)",
    "BT-9": "Python median <=15 s at >=24/25",
    "BT-10": f"defu#111 cold median <={defu_bar} s, >=34 mutants, flags {{10,33,57,58,59}}",
    "BT-11": "cold npx --demo median <=4 s (local registry)",
    "BT-12": "hook no-op Stop p50 <=0.2 s (settings entry, plugin launcher, Codex, harness)",
    "BT-13": "unchanged round 2 p50 <=0.5 s",
    "BT-14": "SIGINT exit <=2 s; 0 orphans, temp dirs, repo changes after INT and KILL",
    "BT-15": "0 mutants off the diff or in config; 0 setup; works without typescript",
    "BT-16": "agent feedback <=3,500 B, no cut, 0 out-of-diff, escape, one probe per survivor",
    "BT-17": "PR markdown <=40 lines, tamper first, FR-103 errors, deterministic JSON",
    "BT-18": ">=10 mutants/s (tracked, claim only if met)",
}

def gate(row_id):
    r = rows.get(row_id)
    if r is None:
        return ("missing", "run-gate: no bt-report row")
    m = json.dumps(r.get("measured"), separators=(",", ":"))
    detail = r.get("detail") or ""
    return (r["status"], f"run-gate: {m[:110]}" + ("" if r["status"] == "pass" or not detail else f" ({detail[:90]})"))

def series(kind, bar_ms):
    if hooks is None:
        return [("missing", f"measure.mjs: no hooks.json")]
    items = hooks.get(kind) or []
    if not items:
        return [("missing", f"measure.mjs: no {kind} series")]
    res = []
    for s in items:
        ok = s["p50"] <= bar_ms and not s["problems"] and s["runs"] >= 30
        res.append(("pass" if ok else "fail", f"{s['label']}: p50 {s['p50']} ms, p95 {s['p95']} ms, n={s['runs']}"
                    + (f", problems: {'; '.join(s['problems'])[:80]}" if s["problems"] else "")))
    return res

def bt16_hooks():
    if hooks is None or not hooks.get("bt16"):
        return [("missing", "measure.mjs: no bt16 rows")]
    res = []
    for r in hooks["bt16"]:
        ok = (r.get("decision") == "block" and r.get("withinSize") and r.get("notCutMidSentence")
              and not r.get("outOfDiffItems") and not r.get("falsePositiveItems")
              and r.get("equivalenceEscape") and r.get("oneProbePerSurvivor"))
        res.append(("pass" if ok else "fail", f"hook {r['fixture']}: {r.get('decision')}, {r.get('reasonBytes', '?')} B"))
    return res

def demo_part():
    if demo is None:
        return [("missing", "idle demo: no demo.json")]
    runs = demo["runs"]
    ok = len(runs) >= 3 and all(r["exit"] == 0 for r in runs) and demo["medianS"] <= 4.0
    return [("pass" if ok else "fail", f"idle demo ({demo['source']}): median {demo['medianS']} s of "
             f"{[r['seconds'] for r in runs]}, exits {[r['exit'] for r in runs]}")]

def combine(parts):
    st = [p[0] for p in parts]
    if "fail" in st:
        return "FAIL"
    if "missing" in st:
        return "MISSING"
    if all(s == "pass" for s in st):
        return "PASS"
    return next(s for s in st if s != "pass").upper()

table = []
for i in range(1, 19):
    rid = f"BT-{i}"
    parts = [gate(rid)]
    if rid == "BT-8":  # P9-R4: the first timed step, measured the same way as the gate
        early = rj(iw / "bt8" / "bt-report.json")
        row = {r["id"]: r for r in (early or {}).get("rows", [])}.get("BT-8")
        if row is None:
            parts.insert(0, ("missing", "bt8 step: no report"))
        else:
            st = row["status"]
            parts.insert(0, (st, "bt8 step (first; profiles in idle-window/bt8/profiles): "
                             + json.dumps(row.get("measured"), separators=(",", ":"))[:110]
                             + ("" if st == "pass" else f" ({(row.get('detail') or '')[:90]})")))
    if rid == "BT-11":
        parts = demo_part() + parts
    elif rid == "BT-12":
        parts += series("bt12", 200)
    elif rid == "BT-13":
        parts += series("bt13", 500)
    elif rid == "BT-16":
        parts += bt16_hooks()
    elif rid == "BT-1":  # P4-E9 raised Python to 25/25; bt_report.py still gates >=24/25
        py = ((rows.get(rid) or {}).get("measured") or {}).get("minPerFixture", {}).get("fx-pytest-py")
        if py is None:
            parts.append(("missing", "P4-E9: no fx-pytest-py recall in the report"))
        else:
            parts.append(("pass" if py.split("/")[0] == "25" else "fail", f"P4-E9 Python 25/25: worst run {py}"))
    result = combine(parts)
    if rid == "BT-10" and result == "FAIL" and rows.get(rid, {}).get("measured"):
        med = rows[rid]["measured"].get("medianWallS")
        if med is not None and med <= 4.0:
            parts.append(("info", f"median {med} s is under the G10 4.0 s ceiling, but G10 needs 1.6x the fastest "
                                  "competitor re-run in the same session and a coordinator ruling: still FAIL here"))
    table.append((rid, BARS[rid], parts, result))

# Extras: Q9 absolute startup (P6-R20), Q9 no-op run, the full ci.
slog = iw / "logs" / "startup.txt"
if slog.exists():
    text = slog.read_text()
    m = re.search(r"--version median ([\d.]+) ms, bare node ([\d.]+) ms, overhead ([\d.]+) ms", text)
    ok = "check-startup: ok" in text and m is not None
    parts = [("pass" if ok else ("fail" if m else "missing"),
              f"--version p50 {m.group(1)} ms, bare node {m.group(2)} ms, overhead {m.group(3)} ms" if m else "no median in the log")]
else:
    parts = [("missing", "startup step not run")]
table.append(("Q9 startup", "--version p50 <=120 ms absolute, overhead <=80 ms (P6-R20)", parts, combine(parts)))
if noop:
    ok = noop["medianMs"] <= 1000 and all(rc == 0 for rc in noop["rcs"])
    parts = [("pass" if ok else "fail", f"median {noop['medianMs']} ms, p95 {noop['p95Ms']} ms, exits {sorted(set(noop['rcs']))}")]
else:
    parts = [("missing", "q9-noop step not run")]
table.append(("Q9 no-op run", "no-op CLI run <=1.0 s", parts, combine(parts)))
# §3.6.23: the deadline is hard. The BT-7 all-not-run variant runs with --budget 10.
metas = sorted((out / "variants" / "all-not-run" / "wouldfail").glob("*.meta.json"))
if metas:
    walls = [(m.name.split(".")[-3], rj(m)["wall_s"]) for m in metas]
    ok = all(w <= 10 + grace_s for _, w in walls)
    parts = [("pass" if ok else "fail", "--budget 10: " + ", ".join(f"{k} {w} s" for k, w in walls))]
else:
    parts = [("missing", "no all-not-run variant runs")]
table.append(("Deadline", f"wall <= budget + kill grace = {10 + grace_s:g} s (§3.6.23)", parts, combine(parts)))
tr = rj(iw / "transcript.json")
if tr:
    parts = [("pass" if tr["rc"] == 0 and tr["bytes"] > 200 else "fail", f"{tr['file']}: exit {tr['rc']}, {tr['bytes']} B")]
else:
    parts = [("missing", "transcript step not run")]
table.append(("Demo transcript", "generated from npx --demo on the RC tarball, exit 0 (P9-D3)", parts, combine(parts)))
inst = {}
if (iw / "installs.jsonl").exists():
    for line in (iw / "installs.jsonl").read_text().splitlines():
        r = json.loads(line)
        inst[r["name"]] = r["rc"]
def inst_text(name):
    p = iw / "installs" / f"{name}.txt"
    return p.read_text(errors="replace") if p.exists() else ""
if inst:
    plugin = [n for n in ("plugin-validate", "marketplace-validate", "marketplace-add", "plugin-install", "plugin-list")]
    listed = "wouldfail" in inst_text("plugin-list")
    ok = all(inst.get(n) == 0 for n in plugin) and listed
    parts = [("pass" if ok else "fail", ", ".join(f"{n} rc {inst.get(n)}" for n in plugin) + f", listed {listed}")]
    table.append(("Plugin install", "local marketplace add + install succeed, plugin listed (P9-D6)", parts, combine(parts)))
    files = [l for l in inst_text("skill-files").splitlines() if l.strip()]
    ok = inst.get("skills-add") == 0 and len(files) > 0
    parts = [("pass" if ok else "fail", f"skills add rc {inst.get('skills-add')}, wouldfail SKILL.md installed at {files[:3]}")]
    table.append(("Skills add", "npx skills add <local checkout> installs the wouldfail skill (P9-D6)", parts, combine(parts)))
else:
    for row, bar in (("Plugin install", "local marketplace add + install succeed (P9-D6)"),
                     ("Skills add", "npx skills add <local checkout> installs the skill (P9-D6)")):
        parts = [("missing", "installs step not run")]
        table.append((row, bar, parts, combine(parts)))
if ci:
    parts = [("pass" if ci["rc"] == 0 else "fail", f"rc {ci['rc']}, wall {ci['wallS']} s")]
else:
    parts = [("missing", "ci step not run")]
table.append(("npm run ci", "full suite green, no flags (P3-W4 M5); wall time recorded", parts, combine(parts)))

lines = [f"# Idle window summary: `{(rep.get('wouldfail') or {}).get('commit', '?')}`", "",
         "| Row | PLAN bar | Measured | Result |", "|---|---|---|---|"]
for rid, bar, parts, result in table:
    measured = "<br>".join(f"{p[1]} [{p[0]}]" for p in parts).replace("|", "\\|")
    lines.append(f"| {rid} | {bar} | {measured} | **{result}** |")
mach = rj(iw / "machine.json") or {}
lines += ["", "## Steps and machine conditions", "",
          f"Load ceiling {load_max} (1-minute). Machine at first start: {json.dumps(mach, separators=(', ', ': '))}", "",
          "| Step | Status | Wall s | Load1 before |", "|---|---|---|---|"]
warn = []
for step, s in state.items():
    lines.append(f"| {step} | {s['status']} | {s['wall']} | {s['load']} |")
    try:
        if step != "prepare" and float(s["load"]) >= load_max:
            warn.append(step)
    except ValueError:
        pass
if warn:
    lines += ["", f"WARNING: these steps started at or above the load ceiling: {', '.join(warn)}"]
lines += ["", "Per-step conditions (before and after): `idle-window/conditions.tsv`. Logs: `idle-window/logs/`."]
text = "\n".join(lines) + "\n"
(iw / "summary.md").write_text(text)
print(text)
bad = [r for r in table if r[3] in ("FAIL", "MISSING")]
sys.exit(1 if bad else 0)
PY
}

# ---- dry run --------------------------------------------------------------------------------------

if [ "$DRY" = 1 ]; then
  log "idle window plan (dry run: nothing is run, written or installed)"
  note "commit       $SHA"
  note "results      ${OUT#"$ROOT"/} ($( [ -f "$IW/sha" ] && echo 'resuming' || echo 'new'))"
  note "work dir     $WORK"
  note "machine      $MACHINE; load ceiling $LOAD_MAX (1-min); wait up to ${WAIT_MAX}s between steps"
  note "defu bar     $DEFU_BAR s"
  note "ci lock      ${CI_LOCK:-not used}; ledger ${CI_LEDGER:-not used}"
  log "pre-flight (now)"
  if below "$(load1)" "$LOAD_MAX"; then note "[ok] 1-minute load $(load1) < $LOAD_MAX"
  else note "[would refuse] 1-minute load $(load1) >= $LOAD_MAX"; fi
  procs="$(test_procs)"
  if [ -z "$procs" ]; then note "[ok] no other test process"
  else note "[would refuse] other test processes:"; printf '%s\n' "$procs" | cut -c1-160 | sed 's/^/        /' | head -20; fi
  note "free memory $(free_mb) MB, swap used $(swap_used_mb) MB, power: $(power_source)"
  log "preconditions"
  check_preconditions
  log "steps"
  for s in $ALL_STEPS; do
    if [ -n "$ONLY" ] && ! in_list "$s" "$ONLY" && [ "$s" != prepare ]; then state="not selected"
    elif step_recorded "$s" && ! in_list "$s" "$REDO"; then state="skip (recorded for $SHORT)"
    else state="run"; fi
    [ "$s" = prepare ] && prepare_fresh && ! in_list prepare "$REDO" && state="skip (outputs fresh for $SHORT)"
    printf '   %-10s %-32s %s\n' "$s" "$state" "$(describe_step "$s")"
  done
  log "then: summary table (BT-1..BT-18, Q9 startup and no-op, deadline, npm run ci, transcript, installs) -> ${IW#"$ROOT"/}/summary.md"
  [ -z "$PRE_PROBLEMS" ] || { printf '\nidle-window: the real run would stop on:%s\n' "$PRE_PROBLEMS"; exit 2; }
  exit 0
fi

if [ "$SUMMARY_ONLY" = 1 ]; then
  [ -d "$IW" ] || die 2 "no idle window recorded for $SHORT"
  summarize
  exit $?
fi

# ---- real run -------------------------------------------------------------------------------------

log "pre-flight"
l="$(load1)"
below "$l" "$LOAD_MAX" || die 3 "1-minute load is $l, not below $LOAD_MAX; pause every agent and try again"
note "1-minute load $l < $LOAD_MAX"
procs="$(test_procs)"
[ -z "$procs" ] || { printf '%s\n' "$procs" | cut -c1-160 >&2; die 3 "other test processes are running (above); stop them first"; }
note "no other test process"
check_preconditions
[ -z "$PRE_PROBLEMS" ] || die 2 "preconditions not met:$PRE_PROBLEMS"

if [ -n "$CI_LOCK" ]; then
  mkdir "$CI_LOCK" 2> /dev/null || {
    if [ -f "$CI_LOCK/pid" ] && ! kill -0 "$(cat "$CI_LOCK/pid")" 2> /dev/null; then rm -rf "$CI_LOCK" && mkdir "$CI_LOCK"
    else die 3 "the ci lock $CI_LOCK is held"; fi
  }
  echo $$ > "$CI_LOCK/pid"; echo "$ROOT (idle window)" > "$CI_LOCK/where"
  trap 'rm -rf "$CI_LOCK"' EXIT
  note "holding the ci lock $CI_LOCK for the whole window"
fi

mkdir -p "$IW/logs"
[ -f "$IW/sha" ] || printf '%s\n' "$SHA" > "$IW/sha"
[ -f "$STATE" ] || printf 'step\tstatus\trc\tstarted_utc\twall_s\tload1_before\n' > "$STATE"
[ -f "$IW/conditions.tsv" ] || printf 'step\twhen\tutc\tload1\tload5\tload15\tfree_mb\tswap_used_mb\tpower\n' > "$IW/conditions.tsv"
conditions() { # conditions <step> <before|after>
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$(date -u +%FT%TZ)" "$(loads | tr ' ' '\t')" \
    "$(free_mb)" "$(swap_used_mb)" "$(power_source)" >> "$IW/conditions.tsv"
}
if [ ! -f "$IW/machine.json" ]; then
  python3 -I - "$IW/machine.json" << PY
import json, sys
json.dump({
  "utc": "$(date -u +%FT%TZ)", "commit": "$SHA", "dirty": $( [ -n "$DIRTY" ] && echo True || echo False ),
  "machine": "$MACHINE", "model": "$( [ "$OS" = Darwin ] && sysctl -n hw.model || uname -n )",
  "cpus": "$( [ "$OS" = Darwin ] && sysctl -n hw.ncpu || nproc )",
  "memoryBytes": "$( [ "$OS" = Darwin ] && sysctl -n hw.memsize || awk '/MemTotal/ {print $2*1024}' /proc/meminfo )",
  "os": "$( [ "$OS" = Darwin ] && echo "macOS $(sw_vers -productVersion)" || uname -sr ) $(uname -m)",
  "node": "$(node --version)", "npm": "$(npm --version)", "python": "$("$PY" --version 2>&1)",
  "python3": "$(python3 --version 2>&1)", "git": "$(git --version)",
  "load": "$(loads)", "freeMB": "$(free_mb)", "swapUsedMB": "$(swap_used_mb)", "power": "$(power_source)",
  "uptime": "$(uptime | sed 's/"//g')", "loadCeiling": "$LOAD_MAX", "defuBar": "$DEFU_BAR",
}, open(sys.argv[1], "w"), indent=1)
PY
fi
printf '%s\tsession\t%s\t%s\n' "$(date -u +%FT%TZ)" "$(loads)" "$(free_mb)MB free" >> "$IW/sessions.tsv"

wait_idle() { # wait_idle <step>: load below the ceiling and no foreign test process, or exit 3
  local waited=0 l p
  while :; do
    l="$(load1)"; p="$(test_procs)"
    if below "$l" "$LOAD_MAX" && [ -z "$p" ]; then return 0; fi
    if [ "$waited" -ge "$WAIT_MAX" ]; then
      [ -z "$p" ] || printf '%s\n' "$p" >&2
      die 3 "not idle before '$1' after ${WAIT_MAX}s (load $l); resume with: bench/idle-window.sh"
    fi
    [ $((waited % 60)) -eq 0 ] && note "waiting for the machine to settle before '$1' (load $l)"
    sleep 15; waited=$((waited + 15))
  done
}

run_step() { # run_step <step>: 0 recorded, else not recorded
  local s="$1" fn t0 t1 rc l
  fn="step_$(printf '%s' "$s" | tr '-' '_')"
  l="$(load1)"
  conditions "$s" before
  log "$s: $(describe_step "$s")"
  t0="$(now_s)"
  set +e
  ( set -euo pipefail; "$fn" ) 2>&1 | tee "$IW/logs/$s.txt"
  rc=${PIPESTATUS[0]}
  set -e
  t1="$(now_s)"
  conditions "$s" after
  if [ "$rc" = 0 ]; then
    printf '%s\tdone\t%s\t%s\t%s\t%s\n' "$s" "$rc" "$(date -u +%FT%TZ)" \
      "$(awk -v a="$t0" -v b="$t1" 'BEGIN { printf "%.1f", b - a }')" "$l" >> "$STATE"
    note "$s recorded"
  else
    note "$s produced no result (rc $rc); not recorded, it runs again on resume"
  fi
  return "$rc"
}

for s in $ALL_STEPS; do
  if [ "$s" = prepare ]; then
    if prepare_fresh && ! in_list prepare "$REDO"; then note "prepare: outputs fresh for $SHORT, skipped"; continue; fi
    run_step prepare || die 2 "prepare failed; see ${IW#"$ROOT"/}/logs/prepare.txt"
    continue
  fi
  if [ -n "$ONLY" ] && ! in_list "$s" "$ONLY"; then continue; fi
  if step_recorded "$s" && ! in_list "$s" "$REDO"; then note "$s: recorded for $SHORT, skipped"; continue; fi
  if in_list "$s" "$REDO" && [ -f "$STATE" ]; then
    grep -v "^$s${TAB}" "$STATE" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
  fi
  in_list "$s" "${UNTIMED_STEPS// /,}" || wait_idle "$s"
  run_step "$s" || true
done

log "summary"
summarize

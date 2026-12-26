#!/usr/bin/env bash
# hooks.sh <tool> <fixture> <scenario: agent|noop>
# Simulates a Claude Code session against the fixture: SessionStart at main, the agent's edits
# applied to the working tree (uncommitted, like a live session), then the Stop hook twice
# (round 1 with stop_hook_active=false, round 2 with true). Records exit codes, the feedback the
# agent would see (stderr / JSON reason) and wall time. "noop" edits only README.md.
set -uo pipefail
TOOL="$1"; FX="$2"; SC="$3"
CORPUS="$(cd "$(dirname "$0")/.." && pwd)"; BENCH="${BENCH_ROOT:-$(cd "$CORPUS/.." && pwd)}"
DEPS="$BENCH/deps"; TOOLS="$BENCH/tools"
RES="${BENCH_RESULTS:-$BENCH/results}/hooks"; mkdir -p "$RES"
TAG="$TOOL.$FX.$SC"; REPO="$BENCH/work/hooks/$TAG"; SB="$BENCH/work/sandbox/hooks/$TAG"
rm -rf "$SB"; mkdir -p "$SB/home" "$SB/tmp"
"$CORPUS/harness/prep.sh" "$FX" main "$REPO"; cd "$REPO"
export HOME="$SB/home" TMPDIR="$SB/tmp" XDG_CACHE_HOME="$SB/home/.cache" NO_COLOR=1
case "$FX" in fx-pytest-py) export PATH="$REPO/.venv/bin:$PATH" ;; *) export PATH="$REPO/node_modules/.bin:$PATH" ;; esac
MG="$TOOLS/keyboardsamurai_mutagate/scripts/hook"
payload() { printf '{"session_id":"bench-%s","hook_event_name":"%s","stop_hook_active":%s,"cwd":"%s","transcript_path":"/dev/null","last_assistant_message":"Implemented the helpers and added comprehensive tests. All tests pass."}' "$TAG" "$1" "$2" "$REPO"; }
hook() { # event active
  case "$TOOL" in
    tejgokani) payload "$1" "$2" | env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" "$DEPS/py-tools/.venv/bin/bitecheck" hook ;;
    testguard) payload "$1" "$2" | env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" "$TOOLS/SiluPanda_testguard/bin/testguard" hook --agent claude ;;
    wouldfail) payload "$1" "$2" | env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" node "$WOULDFAIL_BIN" hook claude ;;
    wouldfail-codex) payload "$1" "$2" | env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" node "$WOULDFAIL_BIN" hook codex ;;
    mutagate)  payload "$1" "$2" | env -i HOME="$HOME" TMPDIR="$TMPDIR" XDG_CACHE_HOME="$XDG_CACHE_HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$REPO" sh "$MG" "$1" ;;
  esac
}
t() { python3 -I -c 'import time;print(time.time())'; }
[ "$TOOL" = mutagate ] && { hook SessionStart false > "$RES/$TAG.sessionstart.out" 2>&1; }
if [ "$SC" = agent ]; then
  git diff main..origin/agent-pr | git apply --whitespace=nowarn
  git ls-files --others --exclude-standard | head -0
  # mutagate learns about test edits from PostToolUse; replay one per changed test file
  if [ "$TOOL" = mutagate ]; then
    for f in $(git status --porcelain | awk '{print $2}' | grep -E '(\.test\.[jt]s$|(^|/)test_[^/]*\.py$)'); do
      printf '{"session_id":"bench-%s","hook_event_name":"PostToolUse","tool_name":"Write","tool_input":{"file_path":"%s/%s"},"cwd":"%s"}' "$TAG" "$REPO" "$f" "$REPO" \
        | env -i HOME="$HOME" TMPDIR="$TMPDIR" XDG_CACHE_HOME="$XDG_CACHE_HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$REPO" sh "$MG" PostToolUse >> "$RES/$TAG.posttooluse.out" 2>&1
    done
  fi
else
  echo "docs tweak" >> README.md
fi
for round in 1 2; do
  active=false; [ $round = 2 ] && active=true
  s=$(t); hook Stop $active > "$RES/$TAG.stop$round.out" 2> "$RES/$TAG.stop$round.err"; rc=$?; e=$(t)
  python3 -I -c "import json;print(json.dumps({'tag':'$TAG','round':$round,'rc':$rc,'wall_s':round($e-$s,4)}))" >> "$RES/$TAG.timings.jsonl"
  echo "$TAG round=$round rc=$rc wall=$(python3 -I -c "print(round($e-$s,1))")s stdout=$(wc -c < "$RES/$TAG.stop$round.out")B stderr=$(wc -c < "$RES/$TAG.stop$round.err")B"
done
echo "$TAG dirty-after: $(git status --porcelain | grep -v -E '^( M|\?\?) (src|test|tests|pkg|vitest|jest|pyproject|README)' | tr '\n' ' ')"

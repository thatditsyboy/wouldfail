#!/usr/bin/env bash
# install.sh <repo-dir> <head-committer-date> [--with-scripts]
# Runs inside wouldfail-study-node or -py with the network ON (protocol §4 step 4). Executes the plan
# from install_plan.py: every "steps" command, then the first "tryInOrder" alternative that succeeds.
# The caller enforces the 10 minute cap (timeout 600). Exit 0 = installed; 10 = drop (reason on
# stdout as "drop: <reason>"); anything else = install failure (drop "install").
set -uo pipefail
REPO="${1:?repo dir}"; HEAD_DATE="${2:?head committer date}"; shift 2
PLAN="$(python3 "${INSTALL_PLAN_PY:-/opt/study/install_plan.py}" "$REPO" --head-date "$HEAD_DATE" "$@")" || exit 2
echo "plan: $PLAN"
field() { python3 -c 'import json,sys; d=json.loads(sys.argv[1]); v=d.get(sys.argv[2]); print("" if v is None else v)' "$PLAN" "$1"; }
DROP="$(field drop)"
if [ -n "$DROP" ]; then echo "drop: $DROP"; exit 10; fi
if [ "$(field node)" = 22 ]; then export PATH="${NODE22_BIN:-/opt/node22/bin}:$PATH"; fi
cd "$REPO"
run_list() {  # $1 = steps|tryInOrder; prints one NUL-free shell-quoted command per line
  python3 -c 'import json,shlex,sys; [print(shlex.join(c)) for c in json.loads(sys.argv[1])[sys.argv[2]]]' "$PLAN" "$1"
}
while IFS= read -r cmd; do
  echo "+ $cmd"
  eval "$cmd" || { echo "drop: install"; exit 1; }
done < <(run_list steps)
alts="$(run_list tryInOrder)"
if [ -n "$alts" ]; then
  while IFS= read -r cmd; do
    echo "+ $cmd"
    if eval "$cmd"; then echo "installed with: $cmd"; exit 0; fi
  done <<< "$alts"
  echo "drop: install"; exit 1
fi
echo "installed"

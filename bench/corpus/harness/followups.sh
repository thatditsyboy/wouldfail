#!/usr/bin/env bash
# Second wave, run after `run.sh tools`: reruns and variants found necessary during the first wave.
H="$(cd "$(dirname "$0")" && pwd)"; R="$H/run_tool.sh"
for fx in fx-vitest-ts fx-jest-js; do for r in "agent-pr r1" "agent-pr r2" "clean-pr r1"; do "$R" mutagate $fx $r; done; done
for fx in fx-vitest-ts fx-jest-js fx-pytest-py; do for r in "agent-pr r1" "agent-pr r2" "clean-pr r1"; do "$R" killdiff-max $fx $r; done; done
for r in "agent-pr r1" "agent-pr r2" "clean-pr r1"; do "$R" honest-tests fx-pytest-py $r; done
for t in mutantgate-s10 tautest-s10; do for fx in fx-vitest-ts fx-jest-js; do for r in "agent-pr r1" "agent-pr r2" "clean-pr r1"; do "$R" $t $fx $r; done; done; done
bash "$H/samples.sh"
for t in tejgokani testguard mutagate; do for fx in fx-vitest-ts fx-pytest-py; do "$H/hooks.sh" $t $fx agent; done; done
echo FOLLOWUPS-DONE

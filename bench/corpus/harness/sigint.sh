#!/usr/bin/env bash
# Interrupt experiment: send SIGINT (like Ctrl-C to the foreground process group) mid-mutation,
# then check git status, leftover temp/sandbox dirs and orphaned test processes.
H="$(cd "$(dirname "$0")" && pwd)"; R="$H/run_tool.sh"
export BENCH_RESULTS="$(cd "$H/../.." && pwd)/results/sigint"
run() { SIGNAL="$1" SIGNAL_AFTER="$2" "$R" "$3" "$4" agent-pr "$5"; }
run INT 8  killdiff-max fx-vitest-ts int
run INT 20 tejgokani   fx-vitest-ts int
run INT 25 honest-tests fx-vitest-ts int
run KILL 25 honest-tests fx-vitest-ts kill
run INT 6  tautest     fx-vitest-ts int
run INT 5  stryker     fx-vitest-ts int
run INT 6  mutmut      fx-pytest-py int
run INT 6  mutagate    fx-vitest-ts int
run INT 8  killdiff-max fx-pytest-py int
run INT 12 tejgokani   fx-pytest-py int
echo SIGINT-DONE

#!/usr/bin/env bash
# samples.sh: collect human/agent-facing output from each tool on fx-vitest-ts agent-pr,
# for the output-quality comparison (terminal text, PR markdown, agent feedback).
set -uo pipefail
CORPUS="$(cd "$(dirname "$0")/.." && pwd)"; BENCH="$(cd "$CORPUS/.." && pwd)"
R="$CORPUS/harness/run_tool.sh"
export BENCH_RESULTS="$BENCH/results/samples"
"$R" killdiff-md fx-vitest-ts agent-pr s1
"$R" testguard-text fx-vitest-ts agent-pr s1
"$R" tejgokani-md fx-vitest-ts agent-pr s1
"$R" control fx-vitest-ts agent-pr s1
"$R" control fx-jest-js agent-pr s1
"$R" control fx-pytest-py agent-pr s1

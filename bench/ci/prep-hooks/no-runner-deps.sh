#!/usr/bin/env bash
# PREP_HOOK for BT-7 variant (b) (TC-BEN-107): runner deps removed -> WF-E303.
set -euo pipefail
rm -f node_modules

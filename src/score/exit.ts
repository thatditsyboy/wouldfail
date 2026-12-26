/**
 * Exit codes (02 §3.4, PLAN §4.2 as amended by R-PM4).
 *
 * `exitCode` is the CLI process exit and `summary.exitCode` (02 §3.1 invariant 5):
 * - an error → 2, 3 or 4, the first digit of its code;
 * - observe mode → 0;
 * - gate mode → 1 for `fail`, for `warn` when `failOn` is `warn`, and for a change with nothing
 *   measured when `failOnUnmeasured` is on (PE-28); else 0.
 */

import type { ExitCode, ScoreVerdict, Verdict } from "../core/report-types.ts";

export type Mode = "gate" | "observe";

export function exitCode(
  error: { readonly code: string } | null,
  mode: Mode,
  verdict: ScoreVerdict,
  failOn: "fail" | "warn",
  /** Nothing was measured and `failOnUnmeasured` is on, whatever set `verdict`. */
  unmeasuredFails = false,
): ExitCode {
  if (error !== null) {
    const digit = Number(error.code.charAt(4));
    if (digit === 2 || digit === 3 || digit === 4) {
      return digit;
    }
    return 4;
  }
  if (mode === "observe") {
    return 0;
  }
  if (unmeasuredFails || verdict === "fail" || (verdict === "warn" && failOn === "warn")) {
    return 1;
  }
  return 0;
}

const RANK: Readonly<Record<Verdict, number>> = { pass: 0, warn: 1, fail: 2 };

/** P4-D15's default decision: the gate-mode exit under `failOn`, whatever the mode. */
export function gateExit(failOn: "fail" | "warn"): (verdict: Verdict) => string {
  return (verdict) => `exit ${exitCode(null, "gate", verdict, failOn)}`;
}

/** P4-D15's hook decision: the hook blocks a verdict at or above `hook.blockOn`. */
export function hookBlocks(verdict: Verdict, blockOn: "fail" | "warn"): string {
  return RANK[verdict] >= RANK[blockOn] ? "block" : "allow";
}

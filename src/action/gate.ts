/**
 * The analyze step's conclusion and outputs (R2, R23, FR-63, FR-66, PLAN §4.2 blocker 6, R-PM4).
 *
 * | context | outcome |
 * |---|---|
 * | observe | success, whatever the verdict or error (the comment says NOT MEASURED or "not blocking") |
 * | gate, verdict ≥ `failOn` | failure |
 * | gate, `unmeasured` | success, NO BREAKS TO RUN in the titles; failure with `failOnUnmeasured` |
 * | gate, repo-caused error | failure, regardless of `fail-on-error` |
 * | gate, usage error | failure: the gate could not be applied as configured |
 * | gate, internal error | failure, regardless of `fail-on-error` (P7-19: a PR can provoke one) |
 * | gate, WF-E322 class internal | as an environment error (P2-W8: the base already failed so) |
 * | gate, environment error | failure only with `fail-on-error: true` |
 *
 * An error is never success-with-PASS: outputs say `verdict=error`, and every rendering says
 * NOT MEASURED (BT-7).
 */
import { ISSUE_URL } from "../core/errors.ts";
import type { ReportErrorClass, ReportV1 } from "../core/report-types.ts";

/**
 * P7-19: what a gate that failed closed on an internal error tells the maintainers. It replaces
 * the error's fix line in results.json, so the comment and the summary say it too.
 */
export const INTERNAL_FAIL_CLOSED = `This is a bug in wouldfail, not a problem in this change: report it at ${ISSUE_URL}. In gate mode an internal error fails the check, because a change can provoke one. To unblock, re-run the job, or set \`"mode": "observe"\` in wouldfail.config.json on the default branch.`;

export interface GateInput {
  readonly verdict: ReportV1["summary"]["verdict"];
  readonly errorClass: ReportErrorClass | null;
  readonly mode: "gate" | "observe";
  readonly failOn: "fail" | "warn";
  readonly failOnError: boolean;
  /** Nothing was measured and the base policy's `failOnUnmeasured` is on (PE-28). */
  readonly unmeasuredFails?: boolean;
  /** The error's code, when there is one: WF-E322 of class internal is exempt from P7-19. */
  readonly errorCode?: string | null;
}

/**
 * P2-W8 under P7-19: WF-E322 with class `internal` means the base already failed the same way, a
 * known limit rather than a crash, so it is gated like an environment error the change did not
 * cause. P7-19 covers the other, unclassified internal errors only.
 */
export function exemptInternal(code: string | null | undefined): boolean {
  return code === "WF-E322";
}

export interface GateDecision {
  readonly fail: boolean;
  /** One line for the log. */
  readonly reason: string;
}

export function decideGate(input: GateInput): GateDecision {
  const { verdict, mode } = input;
  if (mode === "observe") {
    return { fail: false, reason: "observe mode: the job never fails on the result" };
  }
  if (verdict === "error") {
    const cls = input.errorClass ?? "internal";
    const closed = cls === "internal" && !exemptInternal(input.errorCode);
    if (cls === "repo" || cls === "usage" || closed) {
      return {
        fail: true,
        reason:
          cls === "repo"
            ? "gate mode: the change made the run unmeasurable (repo-caused error)"
            : cls === "usage"
              ? "gate mode: the run could not be configured (usage error)"
              : `gate mode: internal error, failing closed (P7-19). ${INTERNAL_FAIL_CLOSED}`,
      };
    }
    return input.failOnError
      ? { fail: true, reason: `gate mode: ${cls} error and fail-on-error is true` }
      : { fail: false, reason: `gate mode: ${cls} error the change did not cause; not measured` };
  }
  if (verdict === "fail" || (verdict === "warn" && input.failOn === "warn")) {
    return {
      fail: true,
      reason: `gate mode: verdict ${verdict} at or above fail-on ${input.failOn}`,
    };
  }
  if (input.unmeasuredFails === true) {
    return { fail: true, reason: "gate mode: no breaks to run and failOnUnmeasured is on" };
  }
  if (verdict === "unmeasured") {
    return { fail: false, reason: "gate mode: no breaks to run; failOnUnmeasured is off" };
  }
  return { fail: false, reason: `gate mode: verdict ${verdict} below fail-on ${input.failOn}` };
}

/** `report-path` output: no absolute path in any output (M-21, R13). */
export const REPORT_PATH_OUTPUT = "$RUNNER_TEMP/wouldfail/results.json";

/** FR-66 outputs in a fixed order. */
export function outputsOf(
  report: ReportV1 | null,
  error: { readonly errorClass: ReportErrorClass } | null,
): Array<readonly [string, string]> {
  if (report === null) {
    return [
      ["verdict", "error"],
      ["error-class", error?.errorClass ?? "internal"],
      ["score", ""],
      ["caught", "0"],
      ["scored", "0"],
      ["survived", "0"],
      ["tamper-errors", "0"],
      ["tamper-warnings", "0"],
      ["report-path", ""],
    ];
  }
  const { summary } = report;
  return [
    ["verdict", summary.verdict],
    ["error-class", summary.error?.class ?? ""],
    ["score", summary.score === null ? "" : String(summary.score)],
    ["caught", String(summary.caught)],
    ["scored", String(summary.scored)],
    ["survived", String(summary.counts.survived)],
    ["tamper-errors", String(summary.tamper.errors)],
    ["tamper-warnings", String(summary.tamper.warnings)],
    ["report-path", REPORT_PATH_OUTPUT],
  ];
}

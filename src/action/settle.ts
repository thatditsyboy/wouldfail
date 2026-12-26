/**
 * How an analyze step ends once its run is over (P7-16, P7-19): the gate decision, and the report
 * or error that results.json, the summary and the comment show.
 *
 * - A thrown error before the mode was known fails closed with the error's exit code (P7-16).
 * - In gate mode an internal error fails the check, whatever `fail-on-error` says, because a
 *   change can provoke one (P7-19, the Phase 7 review's B1). WF-E322 of class internal (the base
 *   already failed the same way, P2-W8) is exempt: gated like an environment error, no bug note. Its fix line then says plainly that
 *   it is a wouldfail bug, links the tracker and names the two ways to unblock.
 */

import { WouldfailError } from "../core/errors.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { unmeasuredFails } from "../report/views.ts";
import { decideGate, exemptInternal, type GateDecision, INTERNAL_FAIL_CLOSED } from "./gate.ts";
import { classOf } from "./results-file.ts";

export interface Outcome {
  readonly report: ReportV1 | null;
  readonly failure: WouldfailError | null;
  /** Null when a failure came before the mode could be told (fail closed, P7-16). */
  readonly mode: "gate" | "observe" | null;
  readonly failOn: "fail" | "warn";
  readonly changed: ReadonlyMap<string, readonly number[]>;
}

export interface Settled {
  /** The report to write and show, its internal causes noted (P7-19). */
  readonly report: ReportV1 | null;
  /** The error to write and show when there is no report. */
  readonly error: WouldfailError;
  /** Null when the mode was never known: the step fails with the error's exit code. */
  readonly decision: GateDecision | null;
  /** The gate failed closed on an internal error. */
  readonly closedOnBug: boolean;
}

/** P7-19: every internal cause's fix line says it is a wouldfail bug and how to unblock. */
export function bugNoted(report: ReportV1): ReportV1 {
  const error = report.summary.error;
  if (error === null) {
    return report;
  }
  const hint = (d: { readonly class: string; readonly hint: string }) =>
    d.class === "internal" ? INTERNAL_FAIL_CLOSED : d.hint;
  return {
    ...report,
    summary: {
      ...report.summary,
      error: {
        ...error,
        hint: hint(error),
        details: error.details.map((d) => ({ ...d, hint: hint(d) })),
      },
    },
  };
}

export function settle(out: Outcome, failOnError: boolean): Settled {
  const thrown = out.failure ?? new WouldfailError("WF-E401", "internal error: no result");
  const cls = out.report?.summary.error?.class ?? (out.failure === null ? null : classOf(thrown));
  const code = out.report?.summary.error?.code ?? (out.failure === null ? null : thrown.code);
  const decision =
    out.report === null && out.mode === null
      ? null
      : decideGate({
          verdict: out.report?.summary.verdict ?? "error",
          errorClass: cls,
          mode: out.report?.run.mode ?? out.mode ?? "gate",
          failOn: out.report?.run.failOn ?? out.failOn,
          failOnError,
          unmeasuredFails: out.report !== null && unmeasuredFails(out.report),
          errorCode: code,
        });
  const closedOnBug =
    cls === "internal" &&
    !exemptInternal(code) &&
    (out.report === null || out.report.summary.verdict === "error") &&
    (decision === null || decision.fail);
  return {
    report: closedOnBug && out.report !== null ? bugNoted(out.report) : out.report,
    error: closedOnBug
      ? new WouldfailError(thrown.code, thrown.message, INTERNAL_FAIL_CLOSED, thrown.details)
      : thrown,
    decision,
    closedOnBug,
  };
}

/**
 * PE-28 report facts the hook needs on its fast path. They live in src/core/ because the hook
 * bundle must not load src/report/ statically (TC-HK-045, check:size); src/report/views.ts
 * re-exports them for every other caller.
 */
import type { ReportV1 } from "./report-types.ts";

/** PE-28: changed source files with code that runs and nothing measured, in report order. */
export function unmeasuredFiles(
  report: ReportV1,
): Array<{ readonly path: string; readonly reason: string }> {
  return report.files.flatMap((f) =>
    f.unmeasuredReason === null ? [] : [{ path: f.path, reason: f.unmeasuredReason }],
  );
}

/** Nothing was measured and `failOnUnmeasured` is on, whatever set the verdict (PE-28). */
export function unmeasuredFails(report: ReportV1): boolean {
  return report.summary.scoreVerdict === "unmeasured" && report.run.failOnUnmeasured;
}

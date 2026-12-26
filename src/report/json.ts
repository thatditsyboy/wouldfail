/**
 * The `json` reporter (FR-51, 02 §2.12): exactly one document on stdout, conforming to
 * `schema/report.v1.json`. The model already holds sanitised, capped strings in schema key order,
 * so this is serialisation only. Byte-identical across runs except `timing` and `run.startedAt`
 * (A8, Q15).
 */
import type { ReportV1 } from "../core/report-types.ts";

export function renderJson(report: ReportV1): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

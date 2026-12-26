/**
 * The sticky comment and the job summary (FR-61, FR-65, FR-121, 01 §6.6, SEC-10, SEC-62, BT-7,
 * R-PM4, R-PM8). The body is the `markdown` reporter's output (`--format markdown`, TC-REP-051);
 * this module adds only what the Action knows: the head SHA links, the PR file list (SEC-08, the
 * SEC-62 banner), the stale and dropped notes, and the analyze job's state (R-PM8). Every
 * untrusted string goes through `render/escape-markdown.ts` (A13).
 */

import type { ReportV1 } from "../core/report-types.ts";
import { codeSpan } from "../render/escape-markdown.ts";
import { advisoryBanner, renderMarkdown, STICKY_MARKER } from "../report/index.ts";
import { unmeasuredFails } from "../report/views.ts";

export { STICKY_MARKER };
export const MAX_COMMENT_CHARS = 60_000;

export type JobState = "success" | "failure" | "cancelled" | "skipped" | "unknown";

export interface RenderContext {
  readonly serverUrl: string;
  readonly owner: string;
  readonly repo: string;
  /** Trusted head SHA (event data) used for every link. */
  readonly headSha: string;
  /** The analyze job's conclusion read from the API (R-PM8); `success` in analyze's own summary. */
  readonly analyze: JobState;
  /** The result is for an older head than the PR's current one (SEC-07). */
  readonly stale: boolean;
  /** The PR's changed files from the API (SEC-08, SEC-62); null in analyze's own summary. */
  readonly changedFiles: readonly string[] | null;
  /** Findings dropped because their path is not in the PR (SEC-08). */
  readonly dropped: number;
}

/** Whether the analyze job's state lets the report's own verdict be shown (R-PM8). */
export function trustsVerdict(report: ReportV1, analyze: JobState): boolean {
  if (analyze === "success") {
    return true;
  }
  // A failed analyze job is consistent with a failing verdict or an error, and with a warn when
  // the report's own gate fails on warn (D-M1); never with a pass.
  const { verdict } = report.summary;
  return (
    analyze === "failure" &&
    (verdict === "fail" ||
      verdict === "error" ||
      (report.run.mode === "gate" &&
        ((verdict === "warn" && report.run.failOn === "warn") || unmeasuredFails(report))))
  );
}

function markers(ctx: RenderContext, sticky: boolean): string[] {
  return sticky ? [STICKY_MARKER, `<!-- wouldfail:head ${ctx.headSha} -->`] : [];
}

/** The comment body (with the sticky marker) or the job summary (without). */
export function renderReport(report: ReportV1, ctx: RenderContext, sticky: boolean): string {
  if (!trustsVerdict(report, ctx.analyze)) {
    return `${[
      ...markers(ctx, sticky),
      `### wouldfail: NOT MEASURED ⚪ · the analyze job ended ${codeSpan(ctx.analyze, { max: 20 })}`,
      "",
      "Its results are not shown as a verdict: a job that failed or was cancelled cannot vouch for what it uploaded. Re-run the workflow; if it fails again, open the analyze job's log.",
    ].join("\n")}\n`;
  }
  return renderMarkdown(report, {
    links: {
      server: ctx.serverUrl,
      repo: `${ctx.owner}/${ctx.repo}`,
      sha: ctx.headSha,
      ...(ctx.changedFiles === null ? {} : { files: ctx.changedFiles }),
    },
    ...(ctx.changedFiles === null ? {} : { changedFiles: ctx.changedFiles }),
    sticky,
    head: ctx.headSha,
    stale: ctx.stale,
    dropped: ctx.dropped,
  });
}

/** Fixed texts for the cases with no usable report (TC-ACT-020, TC-ACT-021, R-PM8). */
export function renderFixed(
  kind: "invalid" | "missing" | "nothing",
  ctx: RenderContext,
  sticky: boolean,
): string {
  const lines =
    kind === "nothing"
      ? ["### wouldfail: nothing to check ⚪", "", "Nothing to check in this push."]
      : kind === "invalid"
        ? [
            "### wouldfail: NOT MEASURED ⚪ · results could not be validated",
            "",
            "wouldfail results could not be validated, so nothing from them is shown.",
          ]
        : [
            `### wouldfail: NOT MEASURED ⚪ · no results (analyze job: ${codeSpan(ctx.analyze, { max: 20 })})`,
            "",
            "The analyze job uploaded no results for this push. Open its log for the reason.",
          ];
  const banner = advisoryBanner(ctx.changedFiles ?? []);
  return `${[...markers(ctx, sticky), ...lines, "", ...banner].join("\n").trimEnd()}\n`;
}

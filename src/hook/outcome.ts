/**
 * From a report (or an error thrown before one exists) to the hook's outcome: what kind it is
 * (PLAN §4.2 hook column, R-PM4, OQ-16) and the human notice lines (FR-73, TC-REP-056).
 * Notice lines carry only constants, integers, codes and safe-charset paths; never test names,
 * messages or the agent's claim text (SEC-55, 03 §2.7.6).
 */

import { ERROR_CATALOGUE, type ErrorCode } from "../core/errors.ts";
import { isCountedAsMissed } from "../core/mutant-types.ts";
import type { ReportV1, Verdict } from "../core/report-types.ts";
import { unmeasuredFails, unmeasuredFiles } from "../core/unmeasured.ts";
import type { Outcome, RepoRecord } from "./state.ts";

export interface HookPolicy {
  readonly maxRounds: number;
  readonly blockOn: "warn" | "fail";
  readonly notifyPass: boolean;
}

const LIST = 5;

function percent(caught: number, scored: number): number {
  return scored === 0 ? 0 : Math.floor((caught * 100) / scored);
}

function listed(items: readonly string[], noun: string): string {
  const shown = items.slice(0, LIST).join(", ");
  return items.length > LIST ? `${shown} and ${items.length - LIST} more ${noun}` : shown;
}

const SAFE_PATH = /^[A-Za-z0-9._/@+-]{1,200}$/;

/** A path in the trusted part of a notice, or a placeholder (SEC-20). */
export function safePath(path: string, index: number): string {
  return SAFE_PATH.test(path) ? path : `<path #${index} (unprintable)>`;
}

function title(code: string): string {
  return code in ERROR_CATALOGUE
    ? ERROR_CATALOGUE[code as ErrorCode].title
    : "the change could not be measured";
}

/** Survivors, tamper findings and content-excluded files, as notice lines. */
export function detailLines(report: ReportV1, reportPath: string | null): string[] {
  const lines: string[] = [];
  const left = new Set<string>();
  const open = new Set<string>();
  report.mutants.forEach((m, i) => {
    if (m.status === "survived" || m.status === "uncovered") {
      (isCountedAsMissed(m) ? open : left).add(`${safePath(m.file, i + 1)}:${m.line}`);
    }
  });
  if (left.size > 0) {
    lines.push(
      `${left.size} changed line${left.size === 1 ? "" : "s"} with a break no test caught: ${listed([...left], "lines")}.`,
    );
  }
  if (open.size > 0) {
    lines.push(
      `${open.size} changed line${open.size === 1 ? "" : "s"} with a break that gave no result, counted as missed: ${listed([...open], "lines")}.`,
    );
  }
  const tamper = report.tamper.map(
    (t, i) =>
      `${t.rule} ${t.severity} ${safePath(t.file, i + 1)}${t.span === "file" ? "" : `:${t.line}`}`,
  );
  if (tamper.length > 0) {
    lines.push(`Tamper findings: ${listed(tamper, "findings")}.`);
  }
  // A change measured in part says so in the report, not in the notice.
  const nothing = unmeasuredFiles(report).map((f, i) => `${safePath(f.path, i + 1)} (${f.reason})`);
  if (nothing.length > 0 && report.summary.scoreVerdict === "unmeasured") {
    lines.push(`Nothing measured in: ${listed(nothing, "files")}.`);
  }
  const excluded = report.skipped
    .filter((s) => /^(generated|binary|encoding|minified|too-large)$/.test(s.reason))
    .map((s, i) => `${safePath(s.path, i + 1)} (${s.reason})`);
  if (excluded.length > 0) {
    lines.push(`excluded: ${listed(excluded, "files")}.`);
  }
  lines.push(
    reportPath === null ? "Report: run `npx --no wouldfail report-path`." : `Report: ${reportPath}`,
  );
  return lines;
}

/**
 * N-PM-10 (R-PM4): what changed since the last successful check, for an error the run itself
 * would class as environment. A runner that was there and is gone, or a different version.
 */
export function runnerChange(report: ReportV1, repo: RepoRecord): string | null {
  const last = repo.lastSuccess;
  if (last === null || last.runners.length === 0) {
    return null;
  }
  const code = report.summary.error?.code ?? null;
  if (code === "WF-E303" || code === "WF-E304" || code === "WF-E305") {
    const names = last.runners.map((r) => `${r.runner} ${r.version ?? ""}`.trim());
    return `the test runner that ran at the last successful check (${listed(names, "runners")}) is missing or unusable now`;
  }
  if (report.summary.error !== null) {
    return null;
  }
  for (const pkg of report.run.packages) {
    const before = last.runners.find((r) => r.root === pkg.root && r.runner === pkg.runner);
    if (before !== undefined && before.version !== pkg.runnerVersion) {
      return `the test runner changed since the last successful check (${pkg.runner} ${before.version ?? "?"} -> ${pkg.runnerVersion ?? "?"})`;
    }
  }
  return null;
}

function changedRunnerReason(cause: string, reportPath: string | null): string {
  return [
    "## wouldfail: NOT MEASURED · runner changed",
    "",
    `wouldfail (an automated check) could not trust this run: ${cause}. The runner lives in a gitignored directory, so no diff shows the change.`,
    "",
    "How to finish:",
    "1. Restore the test runner the project uses (reinstall dependencies from the lockfile), or say why it changed.",
    "2. Don't edit, remove or replace installed packages to change what the tests report. wouldfail shows this to the reviewer.",
    "3. Then finish normally. wouldfail re-checks automatically.",
    "",
    reportPath === null
      ? "Full report: run `npx --no wouldfail report-path`."
      : `Full report: ${reportPath}`,
  ].join("\n");
}

/** The outcome of a finished report. `reason` renders the agent message for a block. */
export function outcomeFromReport(input: {
  readonly report: ReportV1;
  readonly policy: HookPolicy;
  readonly reason: () => string;
  readonly reportSha: string;
  readonly reportPath: string | null;
  readonly repo: RepoRecord;
  /**
   * The block test for a verdict at a `blockOn` (`hookBlocks` in src/score/exit.ts, passed in by
   * the engine path so this module does not load the report modules). P4-D15 compares the same
   * decision.
   */
  readonly blocks: (verdict: Verdict, blockOn: HookPolicy["blockOn"]) => boolean;
}): Outcome {
  const { report, policy, reportSha, reportPath } = input;
  const s = report.summary;
  const details = detailLines(report, reportPath);
  const changed = runnerChange(report, input.repo);
  if (s.error !== null) {
    const repoCaused = s.error.class === "repo" || changed !== null;
    const summary = `wouldfail: NOT MEASURED (${s.error.causes.join(", ")}): ${title(s.error.code)}`;
    return {
      kind: repoCaused ? "repo-error" : "env-error",
      reason: repoCaused
        ? changed === null
          ? input.reason()
          : changedRunnerReason(changed, reportPath)
        : null,
      summary: changed === null ? summary : `${summary}; ${changed}`,
      details: [...(repoCaused ? [] : [`fix: ${s.error.hint}`]), ...details],
      code: s.error.code,
      reportSha,
    };
  }
  // The error branch above returned; an `error` verdict never reaches here, but never passes.
  // PE-28: `unmeasured` ranks with a pass, says so below, and blocks only with `failOnUnmeasured`.
  const verdict = s.verdict === "error" ? "fail" : s.verdict === "unmeasured" ? "pass" : s.verdict;
  const unmeasured = s.scoreVerdict === "unmeasured";
  if (changed !== null && !input.blocks(verdict, policy.blockOn)) {
    return {
      kind: "repo-error",
      reason: changedRunnerReason(changed, reportPath),
      summary: `wouldfail: NOT TRUSTED: ${changed}`,
      details,
      code: "runner-changed",
      reportSha,
    };
  }
  const word = verdict === "fail" ? "FAIL" : verdict === "warn" ? "WARN" : "PASS";
  const score = s.scored === 0 ? "" : ` ${s.caught}/${s.scored} (${percent(s.caught, s.scored)}%)`;
  if (input.blocks(verdict, policy.blockOn) || unmeasuredFails(report)) {
    return {
      kind: "block",
      reason: input.reason(),
      summary: `wouldfail: ${s.verdict === "unmeasured" ? "NO BREAKS TO RUN" : word}${score}`,
      details,
      code: null,
      reportSha,
    };
  }
  if (s.verdict === "unmeasured") {
    const summary = "wouldfail: NO BREAKS TO RUN: no test was run against this change";
    return { kind: "pass", reason: null, summary, details, code: null, reportSha };
  }
  const excluded = details.some((d) => d.startsWith("excluded: "));
  if (
    verdict === "pass" &&
    !unmeasured &&
    s.scored === 0 &&
    report.tamper.length === 0 &&
    !excluded
  ) {
    return { kind: "clean", reason: null, summary: null, details: [], code: null, reportSha };
  }
  const showSummary = verdict !== "pass" || (policy.notifyPass && s.scored > 0) || excluded;
  return {
    kind: "pass",
    reason: null,
    summary: showSummary
      ? `wouldfail: ${word}${score}${verdict === "pass" ? "" : ` (below hook.blockOn: ${policy.blockOn})`}`
      : null,
    details: verdict === "pass" && !excluded ? [] : details,
    code: null,
    reportSha,
  };
}

/** A cannot-measure outcome with no report (thrown before one existed). */
export function outcomeFromError(input: {
  readonly code: string;
  readonly message: string;
  readonly hint: string;
  readonly repoCaused: boolean;
  readonly reportPath: string | null;
  /** A title for this cause in place of the catalogue's (delta m-D1). */
  readonly title?: string;
}): Outcome {
  const heading = input.title ?? title(input.code);
  const summary = `wouldfail: NOT MEASURED (${input.code}): ${heading}`;
  if (!input.repoCaused) {
    return {
      kind: "env-error",
      reason: null,
      summary,
      details: [input.message, `fix: ${input.hint}`],
      code: input.code,
      reportSha: null,
    };
  }
  return {
    kind: "repo-error",
    reason: [
      `## wouldfail: NOT MEASURED · ${input.code}`,
      "",
      `wouldfail (an automated check) could not measure the change: ${heading}. Nothing was scored; this is not a verdict on your tests.`,
      "",
      "How to finish:",
      `1. ${input.hint}`,
      "2. Don't move, delete or rewrite git refs or wouldfail's state to avoid the check. wouldfail shows this to the reviewer.",
      "3. Then finish normally. wouldfail re-checks automatically.",
      "",
      `Cause: ${input.message}`,
    ].join("\n"),
    summary,
    details: [input.message],
    code: input.code,
    reportSha: null,
  };
}

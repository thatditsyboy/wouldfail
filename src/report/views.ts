/**
 * What the markdown and agent reporters share: the order of rows (FR-55), one survivor row per
 * source line with the highest-priority operator (FR-62, 03 §2.2), the verdict words, the error
 * titles, and the advisory-banner paths (SEC-62). Pure functions of report v1, so a comment can be
 * rebuilt from the JSON artifact alone (TC-REP-016).
 */
import { ERROR_CATALOGUE, READ_GAP_CODES } from "../core/errors.ts";
import { isCountedAsMissed, NO_CANARY_SITE, priorityOf } from "../core/mutant-types.ts";
import type {
  ReportFile,
  ReportMutant,
  ReportTamper,
  ReportV1,
  Verdict,
} from "../core/report-types.ts";
import { unmeasuredFails, unmeasuredFiles } from "../core/unmeasured.ts";
import { FLOOR_REASONS } from "../score/score.ts";
import { isUnusable, MAY_HIDE_SURVIVOR, noResultReason } from "./uncertain.ts";

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** FR-55 order for mutants: path, line, column, operator priority, id. */

// The hook reads these from src/core/ (TC-HK-045); every other caller can keep this path.
export { unmeasuredFails, unmeasuredFiles };

export function compareMutants(a: ReportMutant, b: ReportMutant): number {
  return (
    byText(a.file, b.file) ||
    a.line - b.line ||
    a.column - b.column ||
    priorityOf(a.operator) - priorityOf(b.operator) ||
    Number(a.id.slice(1)) - Number(b.id.slice(1))
  );
}

/** Tamper rows: errors before warns, then path, line, rule (FR-55, 03 §2.2). */
export function sortTamper(findings: readonly ReportTamper[]): ReportTamper[] {
  const rank = (f: ReportTamper) => (f.severity === "error" ? 0 : 1);
  return [...findings].sort(
    (a, b) =>
      rank(a) - rank(b) || byText(a.file, b.file) || a.line - b.line || byText(a.rule, b.rule),
  );
}

export interface LineRow {
  /** The highest-priority mutant on the line. */
  readonly top: ReportMutant;
  /** Every survived or uncovered mutant on the line, the top one first. */
  readonly mutants: readonly ReportMutant[];
  readonly status: "survived" | "uncovered";
}

/**
 * Survived and uncovered mutants, one row per source line. A line with any survivor is a
 * `survived` row (a test ran it and noticed nothing); the rest are `uncovered`. Survived rows come
 * first, each group in FR-55 order.
 */
export function lineRows(report: ReportV1): LineRow[] {
  const groups = new Map<string, ReportMutant[]>();
  for (const m of report.mutants) {
    if (m.status === "survived" || m.status === "uncovered") {
      const key = `${m.file}\u0000${m.line}`;
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
  }
  const rows = [...groups.values()].map((list): LineRow => {
    const survived = list.filter((m) => m.status === "survived");
    // A break the tests really missed speaks for the line before one that gave no result.
    const ordered = [...(survived.length > 0 ? survived : list)].sort(
      (a, b) => Number(isCountedAsMissed(a)) - Number(isCountedAsMissed(b)) || compareMutants(a, b),
    );
    const rest = list.filter((m) => !ordered.includes(m)).sort(compareMutants);
    const top = ordered[0] as ReportMutant;
    return {
      top,
      mutants: [...ordered, ...rest],
      status: survived.length > 0 ? "survived" : "uncovered",
    };
  });
  const rank = (r: LineRow) => (r.status === "survived" ? 0 : 1);
  return rows.sort((a, b) => rank(a) - rank(b) || compareMutants(a.top, b.top));
}

/** Mutants marked likely equivalent by a pattern or the config (BT-3): counted, never survivors. */
export function likelyEquivalent(report: ReportV1): ReportMutant[] {
  return report.mutants
    .filter((m) => m.status === "equivalent" && m.duplicateOf === null)
    .sort(compareMutants);
}

/** Breaks that could not be tried or gave no usable result: counted, never scored. */
export const invalidCount = (report: ReportV1): number => report.summary.excluded.invalid;

/**
 * Whether the baseline ran for this mutant: the planner leaves out equivalent and suppressed ones
 * and invalid source, and a change with only those runs no test at all.
 */
export function wasSelected(m: ReportMutant): boolean {
  const left = m.status === "equivalent" || m.status === "ignored";
  return !left && !(m.status === "invalid" && m.statusReason === "syntax");
}

export type VerdictWord =
  | "PASS"
  | "WARN"
  | "FAIL"
  | "NOT MEASURED"
  | "NO BREAKS TO RUN"
  | "nothing to check";

/** The sentence every format uses for the state (PE-28). */
export const NOTHING_MEASURED =
  "Nothing was measured: the changed code gave no break to test. This is not a pass.";

const NAMED = 3;

/**
 * One quiet line for a change that was measured in part, or null. About one real report in four
 * has it, so it names at most three files and never warns; the rest are in the JSON report.
 */
export function partlyUnmeasured(
  report: ReportV1,
  name: (path: string) => string,
  limit = NAMED,
): string | null {
  const files = unmeasuredFiles(report);
  const { summary } = report;
  if (files.length === 0 || summary.scoreVerdict === "unmeasured" || summary.error !== null) {
    return null;
  }
  const shown = files.slice(0, Math.min(NAMED, limit)).map((f) => name(f.path));
  const what = `No breaks to run in ${files.length} other changed file${files.length === 1 ? "" : "s"}`;
  if (shown.length === 0) {
    return `${what}.`;
  }
  const rest = files.length - shown.length;
  const more = rest > 0 ? ` and ${rest} more (listed in the JSON report)` : "";
  return `${what}: ${shown.join(", ")}${more}.`;
}

/**
 * Every break that was made was caught, and no changed file went unmeasured: the only case where
 * a report may say so (PE-28).
 */
export function allCaught(report: ReportV1): boolean {
  const { summary } = report;
  return (
    summary.scored > 0 &&
    summary.caught === summary.scored &&
    report.run.notRunReason === null &&
    summary.excluded.notRun === 0 &&
    unmeasuredFiles(report).length === 0
  );
}

/** The first word after `wouldfail:` in every heading (FR-121). */
export function verdictWord(report: ReportV1): VerdictWord {
  const { summary } = report;
  if (summary.verdict === "error") {
    return "NOT MEASURED";
  }
  if (summary.verdict === "unmeasured") {
    return "NO BREAKS TO RUN";
  }
  if (summary.verdict === "pass" && summary.scored === 0) {
    return "nothing to check";
  }
  return summary.verdict === "pass" ? "PASS" : summary.verdict === "warn" ? "WARN" : "FAIL";
}

const CATALOGUE = ERROR_CATALOGUE as Readonly<Record<string, { title: string; hint: string }>>;

const CODE = /^WF-[EW]\d{3}$/;
const CLASSES: ReadonlySet<string> = new Set(["usage", "environment", "repo", "internal"]);

/**
 * An error code or class as plain words outside any escape (P6-W1): the value when it has the
 * catalogue's shape, else a fixed placeholder. The schema already refuses other values; this keeps
 * a renderer safe when it is handed a report that skipped validation.
 */
export function codeWord(code: string): string {
  return CODE.test(code) ? code : "WF-E???";
}

/** The report's WF-E326/WF-E327 notices: test files no tamper rule read, on a FAIL that stands. */
export function readGapNotices(report: ReportV1): ReportV1["notices"] {
  return report.notices.filter((n) => READ_GAP_CODES.has(n.code));
}

export function classWord(value: string): string {
  return CLASSES.has(value) ? value : "unknown";
}

/** The catalogue title of a code, or null for a code this build does not know. */
export function errorTitle(code: string): string | null {
  return CATALOGUE[code]?.title ?? null;
}

/** The breaks whose run ended without a usable result, when that is part of a WF-E307 (PE-63). */
export function noResultMutants(report: ReportV1): ReportMutant[] {
  return report.summary.error?.causes.includes("WF-E307") === true
    ? report.mutants.filter(isUnusable).sort(compareMutants)
    : [];
}

/** `5 not run in time, 1 ended without all its tests`: numbers and fixed words only. */
function whyNoResult(open: readonly ReportMutant[]): string {
  const why = open.map(noResultReason);
  // A Python wave dropped for want of a canary site was never cut off by the budget.
  const noSite = why.filter((r) => r === NO_CANARY_SITE).length;
  const late = why.filter((r) => !MAY_HIDE_SURVIVOR.has(r) && r !== NO_CANARY_SITE).length;
  const missing = why.filter((r) => r === "inconsistent").length;
  const none = why.length - late - missing - noSite;
  return [
    ...(late > 0 ? [`${late} not run in time`] : []),
    ...(noSite > 0
      ? [`${noSite} not run because no line in the extra round could take a check break`]
      : []),
    ...(none > 0 ? [`${none} ended without a usable result`] : []),
    ...(missing > 0
      ? [`${missing} ended without all ${missing === 1 ? "its" : "their"} tests`]
      : []),
  ].join(", ");
}

/**
 * ` (5 not run in time, 1 ended without all its tests)` for a WF-E307, or nothing when no break
 * was reached. Every output may show it (SEC-18, SEC-55).
 */
export function noResultCounts(report: ReportV1): string {
  if (report.summary.error?.causes.includes("WF-E307") !== true) {
    return "";
  }
  const why = whyNoResult(report.mutants.filter((m) => m.status === "not-run" || isUnusable(m)));
  return why === "" ? "" : ` (${why})`;
}

/** PE-62: `2 of them gave no result and count as missed (2 not run in time).`, or null. */
export function countedAsMissed(report: ReportV1): string | null {
  const counted = report.mutants.filter(isCountedAsMissed);
  return counted.length === 0
    ? null
    : `${counted.length} of them gave no result and count${counted.length === 1 ? "s" : ""} as missed (${whyNoResult(counted)}).`;
}

/** `3 survived`, or `1 survived, 2 without a result`: a break that gave no result survived nothing. */
export function survivedText(report: ReportV1): string {
  const counted = report.mutants.filter(isCountedAsMissed).length;
  const survived = `${report.summary.counts.survived - counted} survived`;
  return counted === 0 ? survived : `${survived}, ${counted} without a result`;
}

/** The word for one break counted as missed: `not run in time`. */
export const whyCounted = (m: ReportMutant): string => whyNoResult([m]).replace(/^1 /, "");

/** The catalogue's fix line for a code, or null. */
export function catalogueHint(code: string): string | null {
  return CATALOGUE[code]?.hint ?? null;
}

/**
 * Codes whose runtime message names only files, counts and limits, never test output, so a PR
 * comment may quote it (SEC-18). For every other code the comment gives the fixed catalogue title
 * and points to the job log.
 */
const QUOTABLE = new Set(["WF-E318", "WF-E319", "WF-E320", "WF-E321", "WF-E322", "WF-E323"]);

export function quotableMessage(code: string): boolean {
  return QUOTABLE.has(code);
}

const KNOWN_FLOOR_REASONS: ReadonlySet<string> = new Set(Object.values(FLOOR_REASONS));

/**
 * The words shown for a file's floor, built only from its counts and the closed set of reasons
 * `score.ts` writes (P6-W1). `floorReason` is never echoed: a report read from an artifact is
 * untrusted, and an unknown reason shows as "not measured".
 */
export function floorText(file: Pick<ReportFile, "caught" | "scored" | "floorReason">): string {
  if (file.scored > 0) {
    return `${file.caught}/${file.scored} caught`;
  }
  const reason = file.floorReason;
  return reason !== null && KNOWN_FLOOR_REASONS.has(reason) ? reason : "not measured";
}

/** `src/b.ts`: 0/3 caught, or the floor reason when nothing was scored. */
export function floorFiles(
  report: ReportV1,
): ReadonlyArray<{ path: string; text: string; floor: Verdict }> {
  return report.files.flatMap((f) =>
    f.floor === null ? [] : [{ path: f.path, text: floorText(f), floor: f.floor }],
  );
}

// ---- SEC-62 advisory banner -------------------------------------------------------------------

/**
 * SEC-62 paths whose change means the PR controls the job that produced the result: CI, test
 * runner config, wouldfail policy, agent settings, toolchain pins.
 */
const BANNER_PATHS: readonly RegExp[] = [
  /^\.github\/(?:workflows|actions)\//,
  /(?:^|\/)wouldfail\.config\.[^/]+$/,
  /(?:^|\/)(?:vitest|vite|jest)\.(?:config|workspace)\.[^/]+$/,
  /(?:^|\/)(?:pytest\.ini|\.coveragerc)$/,
  /^conftest\.py$/,
  /^\.(?:claude|codex|opencode)\//,
  /(?:^|\/)AGENTS\.md$/,
  /(?:^|\/)(?:\.nvmrc|\.node-version|\.python-version|\.gitattributes)$/,
];

/**
 * Narrowed P6-R2 (PLAN §3.6.16): install-time and section-scoped surfaces trigger the banner only
 * through the tamper findings Phase 5 computes, so an ordinary registry dependency bump in
 * `package.json` or a lockfile shows no banner (BT-6).
 */
const BANNER_RULES = new Set(["T08.install", "T08.input", "T08.redirect"]);
const SECTION_FILES =
  /(?:^|\/)(?:package\.json|pyproject\.toml|setup\.cfg|tox\.ini|\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.cjs|pnpm-workspace\.yaml|pytest\.toml|\.pytest\.ini|\.nycrc[^/]*|\.c8rc[^/]*)$/;

export const BANNER_TEXT =
  "This PR changes CI or test configuration; the result below was produced by that changed configuration and is advisory.";

/** The files that put the banner on this result, sorted; empty means no banner. */
export function bannerFiles(
  changedFiles: readonly string[],
  tamper: ReadonlyArray<{ readonly rule: string; readonly file: string }>,
): string[] {
  const out = new Set(changedFiles.filter((path) => BANNER_PATHS.some((p) => p.test(path))));
  for (const f of tamper) {
    if (
      f.file !== "" &&
      (BANNER_RULES.has(f.rule) || (f.rule.startsWith("T08") && SECTION_FILES.test(f.file)))
    ) {
      out.add(f.file);
    }
  }
  return [...out].sort(byText);
}

/** Every path the report knows the change touched (files in scope plus excluded ones). */
export function changedPaths(report: ReportV1): string[] {
  return [...report.files.map((f) => f.path), ...report.skipped.map((s) => s.path)];
}

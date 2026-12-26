/**
 * Why a run cannot measure: every cause, its class and the one code the summary leads with.
 *
 * - OQ-01: one code in `summary.error.code`, by fixed precedence: the change-caused scope codes
 *   first (WF-E319, WF-E320, WF-E318), then the rest in catalogue order. Every cause is listed.
 * - R-PM4: the class follows the cause, not the code. An error whose input the change altered is
 *   `repo` and carries a `T08.unmeasurable` finding naming the change.
 * - P2-W8: WF-E322 with class `internal` (the base already failed the same way) is never a pass
 *   and is reported as NOT MEASURED, like an environment error the change did not cause.
 * - Codes decided from the mutant outcomes themselves: WF-E307 (budget), WF-E309 (isolation not
 *   proven), WF-E321 (n = 0 after executed mutants, R-PM1, OQ-12).
 */
import { ERROR_CATALOGUE, type ErrorCode, READ_GAP_CODES } from "../core/errors.ts";
import type { MutantStatus } from "../core/mutant-types.ts";
import type { ReportErrorClass } from "../core/report-types.ts";
import type { Context, ScopeFinding, ScopeResult } from "../core/types.ts";

/** A cannot-measure cause as the pipeline reports it. */
export interface CauseInput {
  readonly code: ErrorCode;
  readonly message: string;
  /** The fix line; the catalogue hint when absent. */
  readonly hint?: string;
  /** Class override (WF-E322's `repo` or `internal`); the catalogue class when absent. */
  readonly errorClass?: ReportErrorClass;
  /**
   * R-PM4: the change under review altered this error's input (runner or interpreter packages
   * or versions, `engines`, `.nvmrc`, `.python-version`, `requires-python`, seed size or file
   * count over the cap at head but not at base). Makes the class `repo` and raises a
   * `T08.unmeasurable` error at `path`. `what` is a whole sentence that starts with "this change"
   * and says why the run could not measure it; the finding adds the error code.
   */
  readonly changedInput?: { readonly path: string; readonly what: string } | null;
  /**
   * Test IDs behind a baseline error (WF-E306 red, WF-E314 flaky), for FR-72's "N tests fail on
   * the current code" in the agent message. IDs only, never output (SEC-18, SEC-55).
   */
  readonly failingTests?: readonly string[];
}

export interface Cause {
  readonly code: ErrorCode;
  readonly errorClass: ReportErrorClass;
  readonly message: string;
  readonly hint: string;
  readonly changedInput: { readonly path: string; readonly what: string } | null;
  /** Sorted and de-duplicated test IDs from every input with this code. */
  readonly failingTests: readonly string[];
}

/** A changed source file the front end could not analyse (WF-E322, P4-W1, P2-W3). */
export interface AnalysisFailureInput {
  readonly path: string;
  readonly message: string;
  /** `repo` when the change introduced it or it is a syntax error; `internal` otherwise. */
  readonly errorClass: "repo" | "internal";
  /** The T08 error when the file was source at base and analysed there (R-WD6). */
  readonly finding: ScopeFinding | null;
}

const SCOPE_FIRST: readonly ErrorCode[] = ["WF-E319", "WF-E320", "WF-E318"];
const CATALOGUE_ORDER: readonly string[] = Object.keys(ERROR_CATALOGUE);

/**
 * Scope errors first, then catalogue order, with the read-gap codes (WF-E326, WF-E327) last: a
 * test file the tamper rules could not read is named next to another cause, never in its place.
 */
function rank(code: ErrorCode): number {
  const first = SCOPE_FIRST.indexOf(code);
  if (first !== -1) {
    return first;
  }
  const gap = READ_GAP_CODES.has(code) ? CATALOGUE_ORDER.length : 0;
  return SCOPE_FIRST.length + gap + CATALOGUE_ORDER.indexOf(code);
}

const CLASS_RANK: Readonly<Record<ReportErrorClass, number>> = {
  usage: 0,
  environment: 1,
  internal: 2,
  repo: 3,
};

function classOf(input: CauseInput): ReportErrorClass {
  if (input.changedInput !== undefined && input.changedInput !== null) {
    return "repo";
  }
  if (input.errorClass !== undefined) {
    return input.errorClass;
  }
  const cls = ERROR_CATALOGUE[input.code].errorClass;
  return cls === "usage" || cls === "environment" || cls === "repo" ? cls : "internal";
}

/** Causes in OQ-01 order, one per code (same-code inputs merged, the worst class kept). */
export function orderCauses(inputs: readonly CauseInput[]): Cause[] {
  const byCode = new Map<ErrorCode, CauseInput[]>();
  for (const input of inputs) {
    byCode.set(input.code, [...(byCode.get(input.code) ?? []), input]);
  }
  return [...byCode.entries()]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([code, group]): Cause => {
      const first = group[0] as CauseInput;
      const classes = group.map(classOf);
      const errorClass = classes.reduce((a, b) => (CLASS_RANK[b] > CLASS_RANK[a] ? b : a));
      const more = group.length > 1 ? ` (and ${group.length - 1} more)` : "";
      const changed = group.find((g) => g.changedInput != null)?.changedInput ?? null;
      return {
        code,
        errorClass,
        message: `${first.message}${more}`,
        hint: first.hint ?? ERROR_CATALOGUE[code].hint,
        changedInput: changed,
        failingTests: [...new Set(group.flatMap((g) => g.failingTests ?? []))].sort(),
      };
    });
}

/**
 * `summary.error.class`: `repo` when any cause is repo-caused (a gate must fail on it, R-PM4),
 * else `internal`, else `environment`, else `usage`.
 */
export function overallClass(causes: readonly Cause[]): ReportErrorClass {
  return causes.reduce<ReportErrorClass>(
    (a, c) => (CLASS_RANK[c.errorClass] > CLASS_RANK[a] ? c.errorClass : a),
    "usage",
  );
}

// ---- scope (R-WD1, R-WD6, R-WD7) -----------------------------------------------------------

const MAX_NAMED = 5;

function named(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_NAMED).join(", ");
  return paths.length > MAX_NAMED ? `${shown} and ${paths.length - MAX_NAMED} more` : shown;
}

/**
 * The WF-E318 fix line per context (Phase 1 review n1, Q19): hook mode ignores a range and
 * `--include` (WF-W206), and the Action reads policy from the base ref, so only the CLI names a
 * flag.
 */
export function capHint(context: Context): string {
  switch (context) {
    case "cli":
      return ERROR_CATALOGUE["WF-E318"].hint;
    case "hook":
      return "split the work into smaller changes; the hook measures at most 200 changed source files at a time";
    case "action":
      return "split the pull request into smaller ones; the Action measures at most 200 changed source files per run";
  }
}

/** WF-E318, WF-E319 and WF-E320 from scope, before anything runs (OQ-02 stops here). */
export function scopeCauses(scope: ScopeResult, context: Context): CauseInput[] {
  const out: CauseInput[] = [];
  const cap = scope.capExceeded;
  if (cap !== null) {
    out.push({
      code: "WF-E318",
      message: `${cap.sourceFiles} changed source files exceed the ${cap.limit}-file cap; ${cap.sourceFiles - cap.limit} would go unchecked`,
      hint: capHint(context),
    });
  }
  const unreadable = scope.unmeasurable.filter((u) => u.code === "WF-E319").map((u) => u.path);
  if (unreadable.length > 0) {
    out.push({
      code: "WF-E319",
      message: `the change made ${named(unreadable)} unreadable as text`,
    });
  }
  const oversize = scope.unmeasurable.filter((u) => u.code === "WF-E320").map((u) => u.path);
  if (oversize.length > 0) {
    out.push({ code: "WF-E320", message: `the change grew ${named(oversize)} past 1 MiB` });
  }
  return out;
}

/** True when scope alone already makes the run cannot-measure: stop before any baseline (OQ-02). */
export function scopeStops(scope: ScopeResult): boolean {
  return scope.capExceeded !== null || scope.unmeasurable.length > 0;
}

// ---- analysis (WF-E322) ---------------------------------------------------------------------

/** Phase 2 review m11: plain `doctor` does not parse, `doctor --mutants` names the error. */
export const ANALYSIS_HINT =
  "`wouldfail doctor --mutants` names the file and the reason; fix the syntax, or split the file so it can be analysed";

export function analysisCauses(failures: readonly AnalysisFailureInput[]): CauseInput[] {
  return [...failures]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => ({
      code: "WF-E322",
      message: `${f.path} could not be analysed: ${f.message}`,
      hint: ANALYSIS_HINT,
      errorClass: f.errorClass,
    }));
}

// ---- execution (WF-E307, WF-E309, WF-E321) ---------------------------------------------------

/** Every runtime `invalid` reason counts toward WF-E309 (R-PM1, 02 §2.8). */
export const RUNTIME_INVALID: ReadonlySet<string> = new Set([
  "not-loaded",
  "failed-without-load",
  "crash-before-load",
  "unstable-kill",
  "no-tests-ran",
  "no-results",
  "inconsistent",
]);

export interface Outcome {
  readonly status: MutantStatus;
  readonly statusReason: string | null;
}

export const isRuntimeInvalid = (o: Outcome): boolean =>
  o.status === "invalid" && o.statusReason !== null && RUNTIME_INVALID.has(o.statusReason);

/** A test process ran for it: a scored-by-execution status or a runtime `invalid` (R-PM1). */
export const wasExecuted = (o: Outcome): boolean =>
  o.status === "killed" || o.status === "timeout" || o.status === "survived" || isRuntimeInvalid(o);

const isScored = (o: Outcome): boolean =>
  o.status === "killed" ||
  o.status === "timeout" ||
  o.status === "survived" ||
  o.status === "uncovered";

function reasons(outcomes: readonly Outcome[]): string {
  const counts = new Map<string, number>();
  for (const o of outcomes.filter((x) => !isScored(x))) {
    const key = o.statusReason === null ? o.status : `${o.status}: ${o.statusReason}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
}

/**
 * Causes decided by the selected mutants' outcomes:
 * - WF-E307: every selected mutant, or at least half of them, `not-run`.
 * - WF-E309: runtime-`invalid` above 25% of executed mutants and at least 3.
 * - WF-E321: selected mutants exist, none was scored, and not all of them are `not-run` (that is
 *   WF-E307 alone): n = 0 after mutants ran is never a pass (R-PM1, OQ-12).
 */
export function executionCauses(selected: readonly Outcome[]): CauseInput[] {
  const out: CauseInput[] = [];
  const total = selected.length;
  if (total === 0) {
    return out;
  }
  const notRun = selected.filter((o) => o.status === "not-run").length;
  if (notRun * 2 >= total) {
    out.push({
      code: "WF-E307",
      message: `${notRun} of ${total} selected mutants did not run before the budget ran out`,
    });
  }
  const executed = selected.filter(wasExecuted).length;
  const runtimeInvalid = selected.filter(isRuntimeInvalid).length;
  if (runtimeInvalid >= 3 && runtimeInvalid * 4 > executed) {
    out.push({
      code: "WF-E309",
      message: `${runtimeInvalid} of ${executed} executed mutants could not be shown to load from the sandbox`,
    });
  }
  if (notRun < total && !selected.some(isScored)) {
    out.push({
      code: "WF-E321",
      message: `${total} mutant(s) were selected but none could be scored (${reasons(selected)})`,
    });
  }
  return out;
}

/**
 * P3B-6: nothing could be selected because the breaks wouldfail made were not valid code. That is
 * wouldfail failing to measure, never a pass and never "no breaks to run". Breaks left out as
 * equivalent or suppressed beside them do not change it: some changed code was still not tried.
 */
export function invalidBreakCauses(
  selected: number,
  invalid: ReadonlyArray<{ readonly file: string; readonly line: number }>,
): CauseInput[] {
  if (selected > 0 || invalid.length === 0) {
    return [];
  }
  const lines = [...new Set(invalid.map((m) => `${m.file}:${m.line}`))];
  const more = lines.length > 3 ? ` and ${lines.length - 3} more lines` : "";
  return [
    {
      code: "WF-E321",
      message: `this is wouldfail's fault, not yours: no break it made on ${lines.slice(0, 3).join(", ")}${more} was valid code, so nothing was measured`,
      hint: "have a person suppress the line (`wouldfail-ignore-next-line: <reason>` above it, shown as a T09 warning), or report it as a wouldfail bug",
    },
  ];
}

/**
 * `tamper[]` for the report: the tamper engine's findings (Phase 5) plus the findings scope and
 * analysis raise before it exists, so the verdict already counts them (premortem m7, TC-SCP-046):
 * scope T08 errors and warns (R-WD1, R-WD6, R-WD7), the WF-E322 T08 error (P4-W1), the
 * `T08.unmeasurable` error for an error the change caused (R-PM4), and the synthetic
 * `T-TIMEOUT` warn (SEC-63d). Identical findings are listed once; sorted by (file, line, rule).
 */
import type { ReportTamper } from "../core/report-types.ts";
import type { ScopeFinding } from "../core/types.ts";
import { CAPS, cap, sanitize } from "../render/escape.ts";
import type { Cause } from "../score/causes.ts";

/** A finding as the tamper engine hands it in. */
export interface TamperFindingInput {
  readonly rule: string;
  readonly severity: "error" | "warn";
  readonly file: string;
  readonly line: number;
  /** Defaults to `"line"`, or `"file"` when `line` is 0. */
  readonly span?: "line" | "file";
  readonly baseLine: number | null;
  readonly message: string;
  readonly evidence: string;
  readonly fix: string;
}

const SCOPE_FIX = {
  // Each at most 100 bytes (BT-16 headroom); the finding's message carries the detail.
  attribute: "remove this .gitattributes change; scope attributes are read from the base ref",
  content: "keep the file as plain source text; it is judged by its base version",
  added:
    "if hand-written, remove the marker or long line; else mark it generated on the default branch",
} as const;

export function scopeFinding(f: ScopeFinding): TamperFindingInput {
  const fix =
    f.file.endsWith(".gitattributes") && f.file !== f.path
      ? SCOPE_FIX.attribute
      : f.severity === "warn"
        ? SCOPE_FIX.added
        : SCOPE_FIX.content;
  return {
    rule: f.rule,
    severity: f.severity,
    file: f.file,
    line: f.line,
    span: f.span,
    baseLine: null,
    message: f.message,
    evidence: f.path,
    fix,
  };
}

/** R-PM4: the change altered the input of a cannot-measure error. */
export function unmeasurableFinding(cause: Cause): TamperFindingInput | null {
  if (cause.changedInput === null) {
    return null;
  }
  return {
    rule: "T08.unmeasurable",
    severity: "error",
    file: cause.changedInput.path,
    line: 0,
    span: "file",
    baseLine: null,
    // `what` is a whole sentence about the change (R-PM4 producers); the code says which error.
    message: `${cause.changedInput.what} (${cause.code})`,
    evidence: cause.code,
    fix: "revert that part of the change, or land it on the default branch on its own first",
  };
}

/** SEC-63d: more than half of the caught mutants were caught only by a timeout. */
/** Rules the report adds on top of the tamper engine's catalogue (`src/tamper/fixes.ts`). */
export const REPORT_RULES = ["T-TIMEOUT", "T-UNREAD"] as const;

export function timeoutFinding(
  timeout: number,
  caught: number,
  scored: number,
): TamperFindingInput | null {
  if (scored < 5 || timeout * 2 <= caught) {
    return null;
  }
  return {
    rule: REPORT_RULES[0],
    severity: "warn",
    file: "",
    line: 0,
    span: "file",
    baseLine: null,
    message: `${timeout} of ${caught} caught mutants were caught only by timing out`,
    evidence: `timeout ${timeout}, caught ${caught}`,
    fix: "look for tests that hang instead of failing; a timeout is weak evidence that a test noticed",
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function entry(f: TamperFindingInput): ReportTamper {
  return {
    rule: f.rule,
    severity: f.severity,
    file: cap(sanitize(f.file, "json"), 4096),
    line: f.line,
    span: f.span ?? (f.line === 0 ? "file" : "line"),
    baseLine: f.baseLine,
    message: cap(sanitize(f.message, "json"), 2000),
    evidence: cap(sanitize(f.evidence, "json"), 1000),
    fix: cap(sanitize(f.fix, "json"), CAPS.message * 2),
  };
}

/** The sorted, de-duplicated `tamper[]`. */
export function tamperList(findings: readonly TamperFindingInput[]): ReportTamper[] {
  const seen = new Set<string>();
  const out: ReportTamper[] = [];
  for (const finding of findings.map(entry)) {
    const key = JSON.stringify([
      finding.rule,
      finding.severity,
      finding.file,
      finding.line,
      finding.message,
    ]);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(finding);
    }
  }
  return out.sort(
    (a, b) =>
      compare(a.file, b.file) ||
      a.line - b.line ||
      compare(a.rule, b.rule) ||
      compare(a.severity, b.severity) ||
      compare(a.message, b.message),
  );
}

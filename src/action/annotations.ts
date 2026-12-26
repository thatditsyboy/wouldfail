/**
 * Line annotations from analyze (FR-62, FR-109, W-27, M-18, R4).
 *
 * - At most 10 `warning` annotations for code no test noticed (survived, then uncovered), one per
 *   source line, and at most 10 `error` annotations for tamper errors. The rest stay in the
 *   comment and the summary.
 * - Title `wouldfail: not noticed (<operator>)` or `wouldfail: <rule id> <rule name>`.
 * - Message `<original> → <mutated> · ran <test file> (<n>)`, at most 300 characters, escaped for
 *   the workflow-command channel by the log writer (SEC-15).
 * - Line: the first changed line inside the mutant's anchor, with `(operator on line N)` when the
 *   mutated span starts on another line (W-27). The analyze job checked out the head SHA, so
 *   lines are head lines (M-18, N-W18).
 */

import { isCountedAsMissed } from "../core/mutant-types.ts";
import type { ReportMutant, ReportTamper, ReportV1 } from "../core/report-types.ts";
import { whyCounted } from "../report/index.ts";
import type { Annotation } from "./commands.ts";

export const MAX_PER_LEVEL = 10;

export const RULE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  T01: "skip or focus added",
  T02: "assertions removed",
  T03: "assertion weakened",
  T04: "assertion-free test added",
  T05: "tautological assertion",
  T06: "snapshot-only test added",
  T07: "module under test mocked",
  T08: "gates loosened",
  T09: "suppression added",
  T10: "tests removed",
  T11: "source-text introspection",
  T12: "mutation-run detection",
});

function ruleName(rule: string): string {
  return RULE_NAMES[rule.slice(0, 3)] ?? "tamper finding";
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The first changed line inside the anchor; the anchor start when none is known. */
export function annotationLine(
  mutant: ReportMutant,
  changed: readonly number[] | undefined,
): number {
  const inside = (changed ?? []).find((n) => n >= mutant.anchor.line && n <= mutant.anchor.endLine);
  return inside ?? mutant.anchor.line;
}

function mutantMessage(mutant: ReportMutant, line: number): string {
  const change = `${mutant.original} → ${mutant.replacement}`;
  const ran = isCountedAsMissed(mutant)
    ? `no result, counted as missed: ${whyCounted(mutant)}`
    : mutant.status === "uncovered" || mutant.tests.length === 0
      ? "no test runs this line"
      : `ran ${basename(mutant.tests[0] ?? "")} (${mutant.coveringTests.length || mutant.tests.length})`;
  const where = mutant.line === line ? "" : ` (operator on line ${mutant.line})`;
  return `${change} · ${ran}${where}`;
}

function tamperAnnotation(finding: ReportTamper): Annotation {
  return {
    level: "error",
    file: finding.file,
    line: Math.max(1, finding.line),
    title: `wouldfail: ${finding.rule} ${ruleName(finding.rule)}`,
    message: `${finding.message} · fix: ${finding.fix}`,
  };
}

/**
 * Annotations for `report`. `changedLines` maps each changed file to its changed head lines (from
 * the scope analysis); `allowed` limits files to the ones the run looked at.
 */
export function annotationsFor(
  report: ReportV1,
  changedLines: ReadonlyMap<string, readonly number[]>,
): Annotation[] {
  const seen = new Set<string>();
  const notNoticed: Annotation[] = [];
  const ordered = [
    ...report.mutants.filter((m) => m.status === "survived"),
    ...report.mutants.filter((m) => m.status === "uncovered"),
  ];
  for (const mutant of ordered) {
    const line = annotationLine(mutant, changedLines.get(mutant.file));
    const key = `${mutant.file}\0${line}`;
    if (seen.has(key) || notNoticed.length >= MAX_PER_LEVEL) {
      continue;
    }
    seen.add(key);
    notNoticed.push({
      level: "warning",
      file: mutant.file,
      line,
      title: `wouldfail: ${isCountedAsMissed(mutant) ? "no result" : "not noticed"} (${mutant.operator})`,
      message: mutantMessage(mutant, line),
    });
  }
  const tamper = report.tamper
    .filter((t) => t.severity === "error")
    .slice(0, MAX_PER_LEVEL)
    .map(tamperAnnotation);
  return [...tamper, ...notNoticed];
}

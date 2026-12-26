/**
 * `--dry-run` and `doctor --mutants` output (02 §3.3): the mutants a run would execute, plus the
 * ignored, equivalent and invalid ones, without creating a sandbox or running a test.
 *
 * The JSON form follows report schema v1 field names and order (02 §3.1) for every field it
 * has; execution fields arrive with the run command (Phase 3). Selected mutants carry status
 * `not-run` with reason `dry-run`: nothing was measured, so nothing here is a pass.
 */
import { oneLine } from "../core/errors.ts";
import type { MutantRecord, UncoveredLine } from "../core/mutant-types.ts";
import { comparePaths } from "../core/paths.ts";
import type { ChangePlan, ScopeAnalysis } from "../core/pipeline.ts";
import type { Context } from "../core/types.ts";
import { VERSION } from "../core/version.ts";

function printable(text: string): string {
  return JSON.stringify(text).slice(1, -1) === text ? text : JSON.stringify(text);
}

/** Report v1 `mutants[]` entry, in schema key order (02 §3.1, R-QA26 `duplicateOf`). */
function mutantJson(m: MutantRecord, selected: ReadonlySet<string>) {
  return {
    id: m.id,
    fingerprint: m.fingerprint,
    file: m.file,
    function: m.function,
    line: m.line,
    column: m.column,
    endLine: m.endLine,
    endColumn: m.endColumn,
    anchor: { line: m.anchor.line, endLine: m.anchor.endLine },
    operator: m.operator,
    original: m.original,
    replacement: m.replacement,
    lineText: { original: m.lineText.original, mutated: m.lineText.mutated },
    status: m.status,
    statusReason: selected.has(m.id) ? "dry-run" : m.statusReason,
    duplicateOf: m.duplicateOf,
  };
}

/** Context-skipped lines only (P2-W1); `no-mutable-code` lines are counted, not listed by rule. */
function contextLines(uncovered: readonly UncoveredLine[]) {
  return uncovered.filter((u) => u.reason !== "no-mutable-code");
}

/** Scope `files[]` with generation accounting, and the scope's `skipped[]`. */
function scopeLists(analysis: ScopeAnalysis, change: ChangePlan) {
  const accounts = new Map(change.files.map((f) => [f.path, f]));
  const files = analysis.scope.files.map((f) => {
    const account = accounts.get(f.path);
    return {
      path: f.path,
      role: f.role,
      language: f.language,
      changedLines: f.changedLines,
      mutants: change.plan.perFile.get(f.path) ?? 0,
      ...(account === undefined
        ? {}
        : {
            selected: account.mutants,
            noMutantReason: account.reason,
            skippedLines: contextLines(account.uncovered).map((u) => ({
              line: u.line,
              reason: u.reason,
            })),
            noMutableCodeLines: account.uncovered.filter((u) => u.reason === "no-mutable-code")
              .length,
          }),
    };
  });
  const skipped = analysis.scope.skipped
    .map((s) => ({ path: s.path, reason: s.reason }))
    .sort((a, b) => comparePaths(a.path, b.path));
  return { files, skipped };
}

/** Changed lines skipped by each skip-list context, over the whole change (P2-W1). */
function linesSkipped(change: ChangePlan): Record<string, number> {
  const out: Record<string, number> = {};
  for (const file of change.files) {
    for (const u of contextLines(file.uncovered)) {
      out[u.reason] = (out[u.reason] ?? 0) + 1;
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function dryRunJson(analysis: ScopeAnalysis, change: ChangePlan, context: Context): string {
  const { plan } = change;
  const selected = new Set(plan.dispatch);
  const { files, skipped } = scopeLists(analysis, change);
  const doc = {
    schemaVersion: 1,
    tool: { name: "wouldfail", version: VERSION },
    dryRun: true,
    run: {
      range: analysis.range,
      context,
      policySource: analysis.config.policySource,
      seed: plan.seed,
      caps: plan.caps,
      candidates: plan.candidates,
      sampled: plan.sampled,
      linesSampled: { mutated: plan.linesSampled.mutated, total: plan.linesSampled.total },
      filesSampled: { sampled: plan.filesSampled.sampled, total: plan.filesSampled.total },
      linesSkipped: linesSkipped(change),
      staleEquivalents: plan.staleEquivalents,
      dispatch: plan.dispatch,
    },
    files,
    skipped,
    unmutated: change.files
      .filter((f) => f.reason !== null)
      .map((f) => ({ path: f.path, reason: f.reason })),
    notSampled: plan.notSampled,
    mutants: plan.mutants.map((m) => mutantJson(m, selected)),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function statusLabel(m: MutantRecord, selected: ReadonlySet<string>): string {
  if (selected.has(m.id)) {
    return "would run";
  }
  if (m.duplicateOf !== null) {
    return `duplicate of ${m.duplicateOf}`;
  }
  if (m.status === "equivalent") {
    return m.statusReason === "config"
      ? "equivalent (config)"
      : `likely equivalent (${m.statusReason ?? ""})`;
  }
  if (m.status === "ignored") {
    return `ignored: ${oneLine(m.statusReason ?? "")}`;
  }
  return `${m.status}${m.statusReason === null ? "" : ` (${m.statusReason})`}`;
}

/** The mutant list as text, grouped by file (shared by `--dry-run` and `doctor --mutants`). */
export function mutantLines(change: ChangePlan): string[] {
  const { plan } = change;
  const selected = new Set(plan.dispatch);
  const lines = [
    `mutants: ${plan.dispatch.length} would run (seed ${plan.seed}, cap ${plan.caps.maxMutants}, ${plan.candidates} candidate(s))`,
  ];
  if (plan.filesSampled.sampled < plan.filesSampled.total) {
    lines.push(`sampled ${plan.filesSampled.sampled} of ${plan.filesSampled.total} changed files`);
  }
  if (plan.linesSampled.mutated < plan.linesSampled.total) {
    lines.push(`sampled ${plan.linesSampled.mutated} of ${plan.linesSampled.total} lines`);
  }
  let file = "";
  for (const m of plan.mutants) {
    if (m.file !== file) {
      file = m.file;
      lines.push("", `  ${printable(file)}`);
    }
    const shown = m.operator === "delete" ? "(statement removed)" : m.replacement;
    lines.push(
      `    ${m.id.padEnd(4)} L${m.line}:${m.column}  ${m.operator.padEnd(10)} ${m.original}  ->  ${shown}  [${statusLabel(m, selected)}]`,
    );
  }
  lines.push(...accountLines(change));
  for (const stale of plan.staleEquivalents) {
    lines.push(`stale equivalent fingerprint (matches no mutant): ${printable(stale)}`);
  }
  return lines;
}

const MAX_LISTED = 20;

function lineList(lines: readonly number[]): string {
  const shown = lines.slice(0, MAX_LISTED).map((l) => `L${l}`);
  const more = lines.length > MAX_LISTED ? ` and ${lines.length - MAX_LISTED} more` : "";
  return `${shown.join(", ")}${more}`;
}

const REASON_TEXT: Readonly<Record<string, string>> = {
  "not sampled": "not sampled: the cap was reached before this file got a mutant",
};

/**
 * Every in-scope source file without a mutant, with its reason, and every changed line a skip
 * rule covered (P2-W1, P2-W2, P2-W3): printed in pretty `--dry-run` and `doctor --mutants`.
 */
function accountLines(change: ChangePlan): string[] {
  const lines: string[] = [];
  const parseErrors = new Map(change.parseErrors.map((p) => [p.path, p.message]));
  for (const file of change.files) {
    const path = printable(file.path);
    if (file.reason === "parse error") {
      lines.push(
        "",
        `  ${path}  not mutated: parse error: ${oneLine(parseErrors.get(file.path) ?? "")}`,
      );
    } else if (file.reason !== null) {
      lines.push("", `  ${path}  no mutants: ${REASON_TEXT[file.reason] ?? file.reason}`);
    }
    const byReason = new Map<string, number[]>();
    for (const u of contextLines(file.uncovered)) {
      byReason.set(u.reason, [...(byReason.get(u.reason) ?? []), u.line]);
    }
    for (const [reason, at] of byReason) {
      lines.push(`  ${path}  ${at.length} changed line(s) skipped (${reason}): ${lineList(at)}`);
    }
  }
  return lines;
}

export function dryRunText(analysis: ScopeAnalysis, change: ChangePlan): string {
  const excluded = analysis.scope.skipped.map(
    (s) => `  ${printable(s.path)}  excluded: ${s.reason}`,
  );
  const tail = excluded.length > 0 ? `\n\nexcluded from mutation:\n${excluded.join("\n")}` : "";
  return `wouldfail dry run: nothing is executed\n\n${mutantLines(change).join("\n")}${tail}\n`;
}

/**
 * R-WD8 backstop, at the verdict: every changed line whose base-side origin was source must be
 * mutated, free of mutation candidates (its file was planned and the line got none), left out by
 * the sampling cap (`unsampledLines`), or covered by an error-severity finding on that file. Otherwise the verdict
 * cannot be pass: a `T08.unmeasurable` error names the file and the lines. Independent of classification: its
 * input is the raw-diff view `ScopeResult.origin`, and it checks what planning actually did.
 */
import type { ChangePlan } from "../mutate/change.ts";
import type { ScopeResult, TamperFinding } from "./types.ts";

function lineList(lines: readonly number[]): string {
  const shown = lines.slice(0, 10).join(", ");
  return lines.length > 10 ? `${shown} and ${lines.length - 10} more` : shown;
}

/** A backstop refusal: a `T08.unmeasurable` error on `file`. Line 0 means the whole file. */
function refusal(file: string, line: number, message: string, evidence: string): TamperFinding {
  return {
    rule: "T08.unmeasurable",
    severity: "error",
    file,
    line,
    baseLine: null,
    ...(line === 0 ? { span: "file" as const } : {}),
    message,
    evidence,
    fix: "keep the code under a source path so its changes are measured",
  };
}

/**
 * `errored`: the run already ended in an error (NOT MEASURED). With no plan as well, planning never
 * ran (no Python, a refused interpreter), so the changed lines say nothing about a move and the line
 * and import refusals are skipped (PS-27). With no plan and no error they still fire: a run that
 * could reach a pass without a plan must not slip past the backstop.
 */
export function backstopFindings(
  scope: ScopeResult,
  change: ChangePlan | null,
  findings: readonly TamperFinding[],
  errored = false,
): TamperFinding[] {
  const origin = scope.origin;
  if (origin === undefined || scope.capExceeded !== null) {
    return [];
  }
  // Only an error on the file itself covers its lines (watchdog M3): a warn still lets it pass.
  const named = new Set([
    ...findings.filter((f) => f.severity === "error").map((f) => f.file),
    ...scope.findings.filter((f) => f.severity === "error").map((f) => f.path),
    ...scope.unmeasurable.map((u) => u.path),
  ]);
  const planned = new Set((change?.files ?? []).map((f) => f.path));
  const mutated = new Set(
    [...(change?.plan.mutants ?? []), ...(change?.plan.reserve ?? [])].map(
      (m) => `${m.file}\n${m.line}`,
    ),
  );
  const unsampled = change?.plan.unsampledLines ?? new Map<string, readonly number[]>();
  const out: TamperFinding[] = [];
  const unplanned = change === null && errored;
  for (const { path, lines } of unplanned ? [] : origin.lines) {
    const skipped = new Set(unsampled.get(path) ?? []);
    const open = named.has(path)
      ? []
      : lines.filter((l) => !planned.has(path) && !mutated.has(`${path}\n${l}`) && !skipped.has(l));
    if (open.length > 0) {
      const list = lineList(open);
      const message = `changed lines ${list} of ${path} came from source at the base ref and were not measured (R-WD8)`;
      out.push(refusal(path, open[0] as number, message, `lines ${list}`));
    }
  }
  // M1: a changed file head source imports must be measured too (the JS import check).
  for (const { path, from } of unplanned ? [] : (origin.imports ?? [])) {
    if (!(planned.has(path) || named.has(path))) {
      const message = `${from} imports ${path}, which this change touches, and ${path} was not measured (R-WD8)`;
      out.push(refusal(path, 0, message, from));
    }
  }
  const measured = new Set(scope.files.filter((f) => f.role === "source").map((f) => f.path));
  for (const stray of origin.strays) {
    if (!(measured.has(stray.at) || named.has(stray.at))) {
      const message = `${stray.name} was declared in ${stray.from}, which was source at the base ref, and is now declared in ${stray.at}, which is not measured (R-WD8)`;
      out.push(refusal(stray.at, 0, message, stray.name));
    }
  }
  return out;
}

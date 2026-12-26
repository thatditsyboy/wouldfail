/**
 * Reading `results.json` in the report and badge jobs (SEC-06, SEC-70, AB-25, AB-26).
 *
 * The artifact is produced inside the PR's own job, so it is untrusted data (R-PM8, SEC-02):
 * - exactly one file, `$RUNNER_TEMP/wouldfail/results.json`; a regular file, never a symlink;
 *   at most 5 MiB; nothing else from the artifact is read and nothing is executed;
 * - parsed as JSON and validated against the generated report v1 schema: unknown keys rejected,
 *   integers in range, string and array caps, `__proto__`/`constructor`/`prototype` refused;
 * - then the report invariants (02 §3.1): counts add up, the score is caught/scored, the verdict
 *   is `error` exactly when `summary.error` is set.
 * Any failure gives one fixed result, `invalid`, and the caller shows a fixed text (TC-ACT-021).
 */
import type { FsPort } from "../core/ports.ts";
import { reportSchema } from "../core/report-schema.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { schemaProblem } from "./schema-check.ts";

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
export const RESULTS_DIR = "wouldfail";
export const RESULTS_FILE = "results.json";

export type ArtifactResult =
  | { readonly kind: "ok"; readonly report: ReportV1 }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly problem: string };

const SCHEMA = reportSchema();

/**
 * Per-file counts against `mutants[]` (P6-W1, review m8): `mutants`, `caught` and `scored` are the
 * file's own mutants, and a floor comes with its reason and nothing else. Paths are unique.
 */
function fileProblem(report: ReportV1): string | null {
  const own = new Map<string, { all: number; caught: number; scored: number }>();
  for (const m of report.mutants) {
    const t = own.get(m.file) ?? { all: 0, caught: 0, scored: 0 };
    t.all += 1;
    if (m.status === "killed" || m.status === "timeout") {
      t.caught += 1;
      t.scored += 1;
    } else if (m.status === "survived" || m.status === "uncovered") {
      t.scored += 1;
    }
    own.set(m.file, t);
  }
  const seen = new Set<string>();
  for (const f of report.files) {
    if (seen.has(f.path)) {
      return "files[] lists a path twice";
    }
    seen.add(f.path);
    const t = own.get(f.path) ?? { all: 0, caught: 0, scored: 0 };
    if (f.mutants !== t.all || f.caught !== t.caught || f.scored !== t.scored) {
      return "files[] counts do not match mutants[]";
    }
    if ((f.floor === null) !== (f.floorReason === null)) {
      return "files[].floor and files[].floorReason disagree";
    }
    if (f.floorReason !== null && f.caught > 0) {
      return "files[].floorReason is set on a file with a caught mutant";
    }
    if (f.floorReason?.endsWith(" caught") === true && f.floorReason !== `0/${f.scored} caught`) {
      return "files[].floorReason does not match files[].scored";
    }
  }
  return null;
}

/** Semantic invariants the schema cannot express (02 §3.1 invariants 1, 2, 6). */
export function invariantProblem(report: ReportV1): string | null {
  const { summary } = report;
  const { counts, excluded } = summary;
  if (summary.caught !== counts.killed + counts.timeout) {
    return "summary.caught is not killed + timeout";
  }
  if (summary.scored !== summary.caught + counts.survived + counts.uncovered) {
    return "summary.scored is not caught + survived + uncovered";
  }
  // Null exactly when nothing was scored or the run is an error (TC-SCR-032).
  const noScore = summary.scored === 0 || summary.verdict === "error";
  if (noScore ? summary.score !== null : summary.score === null) {
    return "summary.score does not match summary.scored and summary.verdict";
  }
  if (summary.score !== null && Math.abs(summary.score - summary.caught / summary.scored) > 1e-9) {
    return "summary.score is not caught / scored";
  }
  if ((summary.verdict === "error") !== (summary.error !== null)) {
    return "summary.verdict and summary.error disagree";
  }
  if (
    summary.scoreVerdict === "unmeasured"
      ? summary.scored > 0 || summary.verdict === "pass"
      : summary.verdict === "unmeasured"
  ) {
    return "summary.verdict does not match a run that measured nothing";
  }
  const tally = { killed: 0, timeout: 0, survived: 0, uncovered: 0, invalid: 0, ignored: 0 };
  let equivalent = 0;
  let notRun = 0;
  for (const mutant of report.mutants) {
    if (mutant.status === "equivalent") {
      equivalent++;
    } else if (mutant.status === "not-run") {
      notRun++;
    } else {
      tally[mutant.status]++;
    }
  }
  const same =
    tally.killed === counts.killed &&
    tally.timeout === counts.timeout &&
    tally.survived === counts.survived &&
    tally.uncovered === counts.uncovered &&
    tally.invalid === excluded.invalid &&
    tally.ignored === excluded.ignored &&
    equivalent === excluded.equivalent &&
    notRun === excluded.notRun;
  if (!same) {
    return "summary counts do not match mutants[]";
  }
  const files = fileProblem(report);
  if (files !== null) {
    return files;
  }
  const errors = report.tamper.filter((t) => t.severity === "error").length;
  if (
    errors !== summary.tamper.errors ||
    report.tamper.length - errors !== summary.tamper.warnings
  ) {
    return "summary.tamper does not match tamper[]";
  }
  return null;
}

/** Parses and validates artifact bytes. Never throws. */
export function parseArtifact(bytes: Buffer): ArtifactResult {
  if (bytes.length > MAX_ARTIFACT_BYTES) {
    return { kind: "invalid", problem: "larger than 5 MiB" };
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { kind: "invalid", problem: "not JSON" };
  }
  const problem = schemaProblem(SCHEMA, value);
  if (problem !== null) {
    return { kind: "invalid", problem };
  }
  const report = value as ReportV1;
  const broken = invariantProblem(report);
  return broken === null ? { kind: "ok", report } : { kind: "invalid", problem: broken };
}

/** Reads `<dir>/results.json` without following a symlink and without reading past the cap. */
export function readArtifact(fs: FsPort, dir: string): ArtifactResult {
  const path = `${dir.replace(/\/+$/, "")}/${RESULTS_FILE}`;
  const stat = fs.lstat(path);
  if (stat === null) {
    return { kind: "missing" };
  }
  if (stat.kind !== "file") {
    return { kind: "invalid", problem: "not a regular file" };
  }
  if (stat.size > MAX_ARTIFACT_BYTES) {
    return { kind: "invalid", problem: "larger than 5 MiB" };
  }
  const bytes = fs.readFile(path);
  return bytes === null ? { kind: "missing" } : parseArtifact(bytes);
}

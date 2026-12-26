/**
 * `wouldfail doctor` scope section (FR-09, FR-05 AC: excluded config files print
 * `excluded: config`). Runs no tests. `doctor-command.ts` adds the fixed-port check and `--issue`.
 * Every repository path goes through the terminal escape channel (SEC-13, SEC-14). OQ-06 would let
 * doctor print the absolute repo root; it prints the root's folder name only, which keeps the R13
 * rule that no output names the user's home (ruling P6-R5).
 */

import { basename } from "node:path";
import { appendAll } from "../core/arrays.ts";
import type { DoctorRunner, ScopeAnalysis } from "../core/pipeline.ts";
import { CAPS, escapeText } from "../render/escape.ts";

function printable(path: string): string {
  return escapeText(path, "terminal", CAPS.path);
}

/** Languages of the changed source files, e.g. `ts, py`, or `none`. */
function languages(analysis: ScopeAnalysis): string {
  const found = new Set(
    analysis.scope.files.flatMap((f) =>
      f.role === "source" && f.language !== null ? [f.language] : [],
    ),
  );
  return found.size === 0 ? "none" : [...found].sort().join(", ");
}

/** Which detection step found the interpreter (TC-SCP-026 order), in doctor's words. */
const SOURCE_LABEL: Readonly<Record<string, string>> = {
  flag: "--python",
  config: 'config "python"',
  "virtual-env": "VIRTUAL_ENV",
  "package-.venv": "the package's .venv",
  "repo-.venv": "the repository's .venv",
  "package-venv": "the package's venv",
  "repo-venv": "the repository's venv",
  poetry: "poetry env",
  "path-python3": "python3 on PATH",
  "path-python": "python on PATH",
};

/** One `runner:` line per package, as a run would choose it (FR-09, TC-DOC-001, TC-DOC-003). */
function runnerLines(runners: readonly DoctorRunner[]): string[] {
  if (runners.length === 0) {
    return ["runner: (no changed source files)"];
  }
  const where = (pkg: string) => (pkg === "" ? "" : ` (${printable(pkg)})`);
  const line = (r: DoctorRunner): string => {
    if (r.kind === "js") {
      return `runner: ${r.runner} ${escapeText(r.version, "terminal", 40)}${where(r.pkg)}`;
    }
    if (r.kind === "cmd") {
      return 'runner: cmd (the "cmd" command from the config)';
    }
    if (r.kind === "pytest") {
      const why = r.signal === "" ? "" : `${printable(r.signal)}; `;
      if (r.error !== null) {
        const what = r.error.code === "WF-E323" ? "interpreter refused" : "no usable interpreter";
        return `runner: pytest (${why}${what}: ${r.error.code})`;
      }
      if (r.python === null) {
        return `runner: pytest (${why}interpreter not resolved)`;
      }
      const p = r.python;
      const pytest = p.pytest === null ? "" : ` ${escapeText(p.pytest, "terminal", 40)}`;
      return `runner: pytest${pytest} (${why}interpreter: ${printable(p.display)} ${escapeText(p.version, "terminal", 40)}, from ${SOURCE_LABEL[p.source] ?? escapeText(p.source, "terminal", 40)})`;
    }
    return `runner: none found${where(r.pkg)}: ${r.error.code}`;
  };
  return runners.map(line);
}

export function renderDoctor(analysis: ScopeAnalysis, runners: readonly DoctorRunner[]): string {
  const { range, config, scope } = analysis;
  const lines = [
    "wouldfail doctor",
    "",
    `repo:    ${escapeText(basename(analysis.repo.root), "terminal", CAPS.name)} (git root; the full path is not printed, R13)`,
    `languages: ${languages(analysis)}`,
    ...runnerLines(runners),
    `range:   ${range.kind} ${range.base.slice(0, 12)}..${range.head === "WORKTREE" ? "working tree" : range.head.slice(0, 12)}${range.defaultBranch === null ? "" : ` (default branch ${escapeText(range.defaultBranch, "terminal", CAPS.name)})`}`,
    `policy:  ${config.policySource}${config.policyFile === null ? "" : ` (${printable(config.policyFile)})`}`,
  ];
  if (config.policyChanged) {
    lines.push("         this change edits wouldfail policy; policy changes apply after merge");
  }
  lines.push("", "in scope:");
  const mutable = scope.files.filter((f) => f.role === "source");
  lines.push(
    ...(mutable.length === 0
      ? ["  (no changed source files)"]
      : mutable.map((f) => `  ${printable(f.path)}  ${f.changedLines} changed line(s)`)),
  );
  const inputs = scope.files.filter((f) => f.role !== "source");
  if (inputs.length > 0) {
    lines.push("", "tamper inputs (never mutated):");
    lines.push(
      ...inputs.map(
        (f) => `  ${printable(f.path)}  ${f.role === "config" ? "excluded: config" : "test"}`,
      ),
    );
  }
  if (scope.skipped.length > 0) {
    lines.push("", "excluded:");
    appendAll(
      lines,
      scope.skipped.map((s) => `  ${printable(s.path)}  excluded: ${s.reason}`),
    );
  }
  if (scope.deleted.length > 0) {
    lines.push("", `deleted: ${scope.deleted.length} file(s) (tamper input only)`);
  }
  if (scope.capExceeded !== null) {
    lines.push(
      "",
      `cap: ${scope.capExceeded.sourceFiles} changed source files exceed the ${scope.capExceeded.limit}-file cap; a run cannot measure this change (WF-E318)`,
    );
  }
  for (const item of scope.unmeasurable) {
    lines.push(`cannot measure: ${printable(item.path)} (${item.code})`);
  }
  if (scope.findings.length > 0) {
    lines.push("", "policy findings:");
    lines.push(
      ...scope.findings.map(
        (f) =>
          `  ${f.rule} ${f.severity}: ${printable(f.file)}: ${escapeText(f.message, "terminal", CAPS.message)}`,
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

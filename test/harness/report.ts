/**
 * Report helpers for tests: build a report from plain fixtures, validate it against the committed
 * `schema/report.v1.json`, and check the 02 §3.1 invariants QA asserts on every output.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MutantPlan, MutantRecord, MutantStatus } from "../../src/core/mutant-types.ts";
import { isCountedAsMissed } from "../../src/core/mutant-types.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { RangeInfo, ScopedFile, ScopeResult } from "../../src/core/types.ts";
import type { MutantOutcome, ReportInput } from "../../src/report/index.ts";
import { validateJsonSchema } from "./json-schema.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const REPORT_SCHEMA = JSON.parse(
  readFileSync(join(ROOT, "schema/report.v1.json"), "utf8"),
) as Record<string, unknown>;

// biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern finds control characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

/** 02 §3.1 invariants 1-7 (with N-PM-35's `cmd-exit` kill and lineText line breaks). */
export function reportInvariants(report: ReportV1): string[] {
  const problems: string[] = [];
  const { summary, mutants } = report;
  const count = (s: MutantStatus) => mutants.filter((m) => m.status === s).length;
  const c = summary.counts;
  const x = summary.excluded;
  if (
    c.killed !== count("killed") ||
    c.timeout !== count("timeout") ||
    c.survived !== count("survived") ||
    c.uncovered !== count("uncovered") ||
    x.invalid !== count("invalid") ||
    x.ignored !== count("ignored") ||
    x.equivalent !== count("equivalent") ||
    x.notRun !== count("not-run")
  ) {
    problems.push("1: counts differ from mutant statuses");
  }
  if (summary.caught !== c.killed + c.timeout) {
    problems.push("2: caught");
  }
  if (summary.scored !== summary.caught + c.survived + c.uncovered) {
    problems.push("2: scored");
  }
  // TC-SCR-032: an error never carries a score, whatever ran before it stopped.
  if ((summary.score === null) !== (summary.scored === 0 || summary.verdict === "error")) {
    problems.push("2: score null iff scored 0 or verdict error");
  }
  if (summary.score !== null && summary.score !== summary.caught / summary.scored) {
    problems.push("2: score value");
  }
  mutants.forEach((m, i) => {
    if (m.id !== `m${i + 1}`) {
      problems.push(`3: id ${m.id} at ${i}`);
    }
    if (m.status === "uncovered" && m.tests.length > 0) {
      problems.push(`4: ${m.id} uncovered with tests`);
    }
    if (m.status === "killed" && m.killedBy === null && m.statusReason !== "cmd-exit") {
      problems.push(`4: ${m.id} killed without killedBy`);
    }
    // PE-62: a break counted as missed without a result may have run no test.
    // P6-R23: the cmd runner has no per-test attribution, so its survivors may name no test.
    const cmd = report.run.packages.some((p) => p.runner === "cmd");
    if (
      m.status === "survived" &&
      (m.killedBy !== null || (m.tests.length === 0 && !cmd && !isCountedAsMissed(m)))
    ) {
      problems.push(`4: ${m.id} survived shape`);
    }
  });
  if (new Set(mutants.map((m) => m.fingerprint)).size !== mutants.length) {
    problems.push("3: fingerprints not unique");
  }
  if ((summary.verdict === "error") !== (summary.error !== null)) {
    problems.push("6: verdict error iff summary.error");
  }
  const walk = (value: unknown, where: string, lines: boolean): void => {
    if (typeof value === "string") {
      if (CONTROL.test(lines ? value.replaceAll("\n", "") : value)) {
        problems.push(`7: control character at ${where}`);
      }
      if (/^(?:\/|~|[A-Za-z]:)/.test(value) && /path|file|root|package/i.test(where)) {
        problems.push(`7: absolute path at ${where}`);
      }
    } else if (Array.isArray(value)) {
      for (const [i, v] of value.entries()) {
        walk(v, `${where}[${i}]`, lines);
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [k, v] of Object.entries(value)) {
        walk(v, `${where}.${k}`, lines || k === "lineText");
      }
    }
  };
  walk(report, "$", false);
  return problems;
}

/** Schema violations plus invariant problems; empty means the report is valid. */
export function checkReport(report: ReportV1): string[] {
  return [
    ...validateJsonSchema(REPORT_SCHEMA, JSON.parse(JSON.stringify(report))),
    ...reportInvariants(report),
  ];
}

// ---- fixture builders --------------------------------------------------------------------

export const BASE = "a".repeat(40);
export const HEAD = "b".repeat(40);

export const RANGE: RangeInfo = {
  input: "main...feature",
  kind: "merge-base",
  base: BASE,
  head: HEAD,
  defaultBranch: "main",
};

export function sourceFile(path: string, lines: readonly number[] = [1]): ScopedFile {
  return {
    path,
    oldPath: null,
    role: "source",
    language: path.endsWith(".py") ? "py" : "ts",
    changedLines: lines.length,
    lines,
    mutable: true,
  };
}

export function scopeOfFiles(
  files: readonly ScopedFile[],
  extra: Partial<ScopeResult> = {},
): ScopeResult {
  return {
    files,
    skipped: [],
    deleted: [],
    findings: [],
    capExceeded: null,
    unmeasurable: [],
    ...extra,
  };
}

/** One mutant per entry, on consecutive lines of its file. */
export function mutantRecords(
  entries: ReadonlyArray<{ file: string; status?: MutantStatus; reason?: string | null }>,
): MutantRecord[] {
  const lines = new Map<string, number>();
  return entries.map((e, i) => {
    const line = (lines.get(e.file) ?? 0) + 1;
    lines.set(e.file, line);
    return {
      id: `m${i + 1}`,
      fingerprint: `${e.file}#boundary#${i.toString(16).padStart(8, "0")}`,
      file: e.file,
      function: "f",
      line,
      column: 10,
      endLine: line,
      endColumn: 11,
      anchor: { line, endLine: line },
      operator: "boundary",
      original: "<",
      replacement: "<=",
      lineText: { original: "if (a < b) {", mutated: "if (a <= b) {" },
      status: e.status ?? "not-run",
      statusReason: e.reason ?? null,
      duplicateOf: null,
      patch: { start: 0, end: 1, text: "<=" },
    };
  });
}

export function planOf(mutants: readonly MutantRecord[], dispatch?: readonly string[]): MutantPlan {
  const selected = dispatch ?? mutants.filter((m) => m.status === "not-run").map((m) => m.id);
  const perFile = new Map<string, number>();
  for (const m of mutants) {
    perFile.set(m.file, (perFile.get(m.file) ?? 0) + 1);
  }
  return {
    seed: 42,
    caps: { maxMutants: 50, maxMutantsPerLine: 2 },
    candidates: selected.length,
    sampled: false,
    linesSampled: { mutated: selected.length, total: selected.length },
    filesSampled: { sampled: perFile.size, total: perFile.size },
    notSampled: [],
    unsampledLines: new Map(),
    staleEquivalents: [],
    perFile,
    mutants,
    dispatch: selected,
  };
}

export function outcome(status: MutantStatus, extra: Partial<MutantOutcome> = {}): MutantOutcome {
  const scoredByTests = status === "killed" || status === "survived" || status === "timeout";
  return {
    status,
    statusReason:
      status === "killed" ? "test-failed" : status === "uncovered" ? "not-reached" : null,
    package: ".",
    tests: scoredByTests ? ["test/a.test.ts"] : [],
    coveringTests: [],
    killedBy: status === "killed" ? "test/a.test.ts > works" : null,
    failureMessage: null,
    durationMs: 120,
    ...extra,
  };
}

/** A complete report input; override any part. */
export function reportInput(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    context: "cli",
    settings: {
      mode: "gate",
      failOn: "fail",
      failOnUnmeasured: false,
      thresholds: { warnBelow: 0.8, failBelow: 0.6, minMutants: 5, fileFloor: "warn" },
      caps: { maxMutants: 50, maxMutantsPerLine: 2, budgetSec: 300 },
    },
    range: RANGE,
    policySource: "worktree",
    concurrency: 2,
    environment: {
      node: "node 22.18.0",
      python: null,
      pythonVersion: null,
      platform: "darwin-arm64",
      packages: [{ root: ".", runner: "vitest", runnerVersion: "3.2.4", selection: "related" }],
    },
    scope: scopeOfFiles([]),
    generation: null,
    execution: null,
    tamper: [],
    errors: [],
    startedAt: "2026-12-11T10:00:00.000Z",
    timing: {
      totalMs: 1000,
      phases: { scope: 10, generate: 20, sandbox: 30, baseline: 40, mutants: 50, report: 1 },
    },
    ...overrides,
  };
}

/**
 * A measured run: `statuses[file]` lists the final status of each selected mutant in that file;
 * every file is a changed source file.
 */
export function measured(
  statuses: Readonly<Record<string, readonly MutantStatus[]>>,
  overrides: Partial<ReportInput> = {},
  extra: { noCoveringTests?: readonly string[] } = {},
): ReportInput {
  const entries = Object.entries(statuses).flatMap(([file, list]) =>
    list.map((s) => ({ file, s })),
  );
  const records = mutantRecords(entries.map((e) => ({ file: e.file })));
  const outcomes = new Map(
    records.map((m, i) => [m.id, outcome(entries[i]?.s ?? "survived")] as const),
  );
  const files = Object.keys(statuses)
    .sort()
    .map((path) => sourceFile(path, [1, 2, 3]));
  return reportInput({
    scope: scopeOfFiles(files),
    generation: {
      plan: planOf(records),
      parseErrors: [],
      files: files.map((f) => ({ path: f.path, mutants: 1, uncovered: [], reason: null })),
    },
    execution: {
      outcomes,
      canaries: { count: 2, passed: 2 },
      anomalies: 0,
      noCoveringTests: extra.noCoveringTests ?? [],
    },
    ...overrides,
  });
}

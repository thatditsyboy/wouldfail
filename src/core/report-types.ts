/**
 * Report schema v1 (02 §3.1 as amended by PLAN §3.6): the TypeScript contract. The JSON Schema
 * is built from the same declarations in `report-schema.ts`; `schema/report.v1.json` is generated
 * from it and drift-checked (Q11).
 *
 * Amendments to the 02 §3.1 text, all additive: the 9-class operator enum (G1, PLAN §3.6.11);
 * `mutants[].duplicateOf` (R-QA26); `run.linesSampled` (R-QA23), `run.filesSampled` and
 * `notSampled` (OQ-03); `run.linesSkipped`, `unmutated`, `files[].skippedLines` and
 * `files[].unsampledLines` (P2-W1, P2-W2, P2-W5 M5); `run.notRunReason` (OQ-02);
 * `summary.error.class`, `.causes` and `.details` (OQ-01, R-PM4, P2-W8); `files[].caught`,
 * `.scored`, `.floor` and `.floorReason` and `summary.floorVerdict` (§3.6.3, R-PM1, P4-R2);
 * `summary.verdict` `unmeasured`, `run.failOnUnmeasured` and `files[].unmeasuredReason` (PE-28);
 * `run.thresholds.fileFloor`; `tamper[].span` (OQ-24); `run.nonce` (P7-15). `run.node`/`run.python`
 * carry a name and version only, and no path field may be absolute (R13, OQ-06).
 */
import type { MutantStatus, Operator } from "./mutant-types.ts";
import type { Context, Language, RangeKind, Role } from "./types.ts";

export type Verdict = "pass" | "warn" | "fail";
/** PE-28: changed code that runs, and nothing scored. Never a pass, and not an error. */
export type ScoreVerdict = Verdict | "unmeasured";
export type FinalVerdict = ScoreVerdict | "error";
export type FileFloorSetting = "warn" | "fail" | "off";
export type PolicySource = "worktree" | "base" | "file" | "defaults";
/** `summary.error.class`. `internal` is WF-E322 when the base already failed the same way (P2-W8). */
export type ReportErrorClass = "usage" | "environment" | "repo" | "internal";
export type ExitCode = 0 | 1 | 2 | 3 | 4;
export type RunnerId = "vitest" | "jest" | "pytest" | "cmd";
/** Context-skip reasons counted in `run.linesSkipped` (P2-W1). */
export const LINE_SKIP_REASONS = [
  "assertion",
  "import",
  "literal-constant",
  "logging",
  "type-only",
] as const;
export type LineSkipReason = (typeof LINE_SKIP_REASONS)[number];

export const MUTANT_STATUSES: readonly MutantStatus[] = [
  "killed",
  "timeout",
  "survived",
  "uncovered",
  "invalid",
  "ignored",
  "equivalent",
  "not-run",
];

export interface ReportPackage {
  readonly root: string;
  readonly runner: RunnerId;
  readonly runnerVersion: string | null;
  readonly selection: "related" | "all" | "none";
}

export interface ReportRun {
  readonly range: {
    readonly input: string | null;
    readonly kind: RangeKind;
    readonly base: string;
    readonly head: string;
    readonly defaultBranch: string | null;
  };
  readonly mode: "gate" | "observe";
  readonly failOn: "fail" | "warn";
  /** Config `failOnUnmeasured` (PE-28). */
  readonly failOnUnmeasured: boolean;
  readonly context: Context;
  readonly policySource: PolicySource;
  /** uint32; null when the run stopped before generation (OQ-02). */
  readonly seed: number | null;
  readonly thresholds: {
    readonly warnBelow: number;
    readonly failBelow: number;
    readonly minMutants: number;
    readonly fileFloor: FileFloorSetting;
  };
  readonly caps: {
    readonly maxMutants: number;
    readonly maxMutantsPerLine: number;
    readonly budgetSec: number;
  };
  readonly concurrency: number;
  readonly packages: readonly ReportPackage[];
  /** Name and version only, e.g. `node 22.18.0` (OQ-06). */
  readonly node: string;
  readonly python: string | null;
  readonly pythonVersion: string | null;
  readonly platform: string;
  readonly candidates: number;
  readonly sampled: boolean;
  readonly incomplete: boolean;
  readonly canaries: { readonly count: number; readonly passed: number };
  readonly anomalies: number;
  readonly staleEquivalents: readonly string[];
  readonly linesSampled: { readonly mutated: number; readonly total: number } | null;
  readonly filesSampled: { readonly sampled: number; readonly total: number } | null;
  readonly linesSkipped: Readonly<Record<LineSkipReason, number>>;
  readonly notRunReason: "cannot-measure" | null;
  readonly startedAt: string;
  /** `--no-bail` was in effect (study flag, `plan/study/no-bail-spec.md`). */
  readonly noBail: boolean;
  /** Test cases the range added or modified (no-bail spec §5); empty until Phase 5's extractor. */
  readonly changedTests: readonly ReportChangedTest[];
  /**
   * Action context only: `<run id>.<run attempt>.<32 hex>`, drawn by the analyze step that wrote
   * results.json, so the report and badge jobs accept only that step's results (P7-15). Null in
   * every other context.
   */
  readonly nonce: string | null;
}

export interface ReportChangedTest {
  readonly id: string;
  readonly file: string;
  readonly change: "added" | "modified";
  readonly pattern: string;
}

export interface ReportErrorDetail {
  readonly code: string;
  readonly class: ReportErrorClass;
  readonly message: string;
  readonly hint: string;
  /** IDs of the tests behind a baseline error (FR-72), at most 10, sorted; never output. */
  readonly failingTests: readonly string[];
  /** How many tests that is in all (may exceed the 10 listed). */
  readonly failingTestCount: number;
}

export interface ReportError extends ReportErrorDetail {
  /** Every cause's code, in OQ-01 precedence order; `code` is the first. */
  readonly causes: readonly string[];
  /** One entry per cause, same order, so every human output can name each one (OQ-01). */
  readonly details: readonly ReportErrorDetail[];
}

export interface ReportSummary {
  readonly verdict: FinalVerdict;
  /** `unmeasured` stays here when a tamper finding or the file floor sets `verdict` (PE-28). */
  readonly scoreVerdict: ScoreVerdict;
  readonly tamperVerdict: Verdict;
  /** Worst per-file floor (PLAN §3.6.3); `pass` when no file has one. */
  readonly floorVerdict: Verdict;
  readonly score: number | null;
  readonly caught: number;
  readonly scored: number;
  readonly counts: {
    readonly killed: number;
    readonly timeout: number;
    readonly survived: number;
    readonly uncovered: number;
  };
  readonly excluded: {
    readonly invalid: number;
    readonly ignored: number;
    readonly equivalent: number;
    readonly notRun: number;
  };
  readonly tamper: { readonly errors: number; readonly warnings: number };
  readonly exitCode: ExitCode;
  readonly error: ReportError | null;
}

export const UNMEASURED_REASONS = [
  "no break fits the changed lines",
  "every break was equivalent or suppressed",
  "no break gave valid code",
] as const;
export type UnmeasuredReason = (typeof UNMEASURED_REASONS)[number];

export interface ReportFile {
  readonly path: string;
  readonly role: Role;
  readonly language: Language | null;
  readonly changedLines: number;
  /** Reported mutants for the file (selected plus excluded ones). */
  readonly mutants: number;
  readonly caught: number;
  readonly scored: number;
  readonly floor: Verdict | null;
  readonly floorReason: string | null;
  /** Why an in-scope source file has no selected mutant (P2-W2, P2-W4), else null. */
  readonly noMutantReason: string | null;
  /** Why nothing was measured in a changed source file with code that runs, else null (PE-28). */
  readonly unmeasuredReason: UnmeasuredReason | null;
  /** Changed lines with a candidate that got no mutant under the cap (P2-W5 M5). */
  readonly unsampledLines: readonly number[];
  /** Changed lines a skip-list context covered (P2-W1). */
  readonly skippedLines: ReadonlyArray<{ readonly line: number; readonly reason: LineSkipReason }>;
}

export interface ReportMutant {
  readonly id: string;
  readonly fingerprint: string;
  readonly file: string;
  readonly package: string;
  readonly function: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly anchor: { readonly line: number; readonly endLine: number };
  readonly operator: Operator;
  readonly original: string;
  readonly replacement: string;
  readonly lineText: { readonly original: string; readonly mutated: string };
  readonly status: MutantStatus;
  readonly statusReason: string | null;
  readonly duplicateOf: string | null;
  readonly tests: readonly string[];
  readonly coveringTests: readonly string[];
  readonly killedBy: string | null;
  readonly failureMessage: string | null;
  /** True only when the 20-entry cap cut `coveringTests` (never with `--no-bail`). */
  readonly coveringTestsTruncated: boolean;
  /** `--no-bail`: every selected test that failed, sorted; null otherwise. */
  readonly failingTests: readonly string[] | null;
  /** False when a timeout cut the run short; null when `failingTests` is null. */
  readonly failingTestsComplete: boolean | null;
  /** Run because every selected mutant of its line was caught (PR-3A-12). */
  readonly escalated: boolean;
}

export interface ReportTamper {
  readonly rule: string;
  readonly severity: "error" | "warn";
  readonly file: string;
  /** Head line; 0 with `span: "file"` for a whole-file finding (OQ-24). */
  readonly line: number;
  readonly span: "line" | "file";
  readonly baseLine: number | null;
  readonly message: string;
  readonly evidence: string;
  readonly fix: string;
}

export interface ReportTiming {
  readonly totalMs: number;
  readonly phases: {
    readonly scope: number;
    readonly generate: number;
    readonly sandbox: number;
    readonly baseline: number;
    readonly mutants: number;
    readonly report: number;
  };
  readonly perMutantMs: Readonly<Record<string, number>>;
}

export interface ReportV1 {
  readonly schemaVersion: 1;
  readonly tool: { readonly name: "wouldfail"; readonly version: string };
  readonly run: ReportRun;
  readonly summary: ReportSummary;
  readonly files: readonly ReportFile[];
  readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  /** In-scope source files the front end did not mutate, with the reason (P2-W2, P2-W4). */
  readonly unmutated: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  /** Changed source files with candidates that got no mutant under the cap (OQ-03). */
  readonly notSampled: readonly string[];
  readonly mutants: readonly ReportMutant[];
  readonly tamper: readonly ReportTamper[];
  readonly timing: ReportTiming;
  /**
   * Notices of the run (OQ-07, P8-11): the warnings and notices of the hook Stop that wrote
   * `last-report.json` (WF-W101, WF-W206, WF-W207, ...). Required, empty when there are none,
   * while the schema is strict before v0.1.0 (P6-R18); only the hook fills it today.
   */
  readonly notices: ReadonlyArray<{ readonly code: string; readonly message: string }>;
}

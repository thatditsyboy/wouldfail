/**
 * What one runner process produced, normalised across vitest, jest, pytest and `--cmd`
 * (02 §2.9.2), and the per-mutant execution result. Shared by runners/ (which produce
 * observations) and classify/ (which decides statuses), which may not import each other.
 */
import type { MutantStatus } from "./mutant-types.ts";

/** One test case's outcome in runner order. Skips and xfail map per 02 §2.9.2. */
export type TestOutcome = "passed" | "failed" | "skipped" | "xfailed" | "xpassed";

export interface TestResult {
  /** Canonical id: `<file>::<suite > name>` (JS) or the pytest node id (no-bail spec §5). */
  readonly id: string;
  /** Repo-relative test file. */
  readonly file: string;
  readonly outcome: TestOutcome;
  /** First failure message, raw (redacted before it reaches a report). */
  readonly message: string | null;
  readonly durationMs: number;
}

/** A test file that failed to load or collect (suite-level error). */
export interface FileError {
  readonly file: string;
  readonly message: string;
}

export interface ParsedResults {
  /** In runner order: the first failure is `killedBy` (02 §2.8). */
  readonly tests: readonly TestResult[];
  readonly fileErrors: readonly FileError[];
  /** Per test file wall time, ms (for the timeout formula). */
  readonly fileDurations: ReadonlyMap<string, number>;
  /**
   * vitest or jest: every test passed, and obsolete snapshots alone made the runner fail. They do
   * so in CI mode, which wouldfail uses; no test failed.
   */
  readonly obsoleteOnly?: boolean;
}

export type ResultsProblem = "missing" | "too-large" | "malformed";

/** Everything the decision table needs about one run. */
export interface RunObservation {
  readonly status: number | null;
  readonly signal: string | null;
  readonly spawnError: string | null;
  /** Killed at its per-mutant timeout. */
  readonly timedOut: boolean;
  /** Killed by the sampler's memory or process cap. */
  readonly resourceLimit: boolean;
  /** Stopped because the global deadline passed or the run was interrupted. */
  readonly aborted: boolean;
  readonly results: ParsedResults | null;
  readonly resultsProblem: ResultsProblem | null;
  /** The mutated module began executing (load proof); `null` when there is no proof mechanism. */
  readonly loaded: boolean | null;
  readonly durationMs: number;
  /** Output captured for diagnostics: the stdout and stderr tails. */
  readonly output: string;
  /** A contention marker appeared anywhere in the full output, even past the tails. */
  readonly contention?: boolean;
}

/** The run's mode: a runner with per-test results, or `--cmd` (exit code only). */
export type RunMode = "runner" | "cmd";

export interface Classified {
  readonly status: MutantStatus;
  readonly statusReason: string | null;
  readonly killedBy: string | null;
  readonly failureMessage: string | null;
  /** --no-bail: every failing test id, sorted (null otherwise). */
  readonly failingTests: readonly string[] | null;
}

/** The decision functions classify/ provides; injected because runners/ may not import it. */
export interface Classifier {
  classify(input: {
    /** The package's baseline already failed for obsolete snapshots alone. */
    readonly obsoleteAtBaseline?: boolean;
    readonly observation: RunObservation;
    readonly mode: RunMode;
    readonly baselinePassed: ReadonlySet<string>;
    readonly noBail: boolean;
    /** Selected tests that passed at baseline; a survivor must list them all (N-PM-15). */
    readonly expected?: ReadonlySet<string>;
  }): Classified;
  needsConfirmation(
    classified: Classified,
    context: {
      readonly startedDirty: boolean;
      readonly output: string;
      readonly contention?: boolean;
    },
  ): boolean;
  confirmKill(first: Classified, rerun: Classified): Classified;
  canaryPassed(classified: Classified, observation: RunObservation, mode?: RunMode): boolean;
}

/** Execution fields of one reported mutant (report v1 `mutants[]`, plus the no-bail fields). */
export interface MutantExecution {
  readonly status: MutantStatus;
  readonly statusReason: string | null;
  readonly killedBy: string | null;
  /** Redacted, at most 500 characters (NFR-15). */
  readonly failureMessage: string | null;
  /** Selected test files, sorted. */
  readonly tests: readonly string[];
  /** Covering test ids, sorted; capped at 20 unless `--no-bail`. */
  readonly coveringTests: readonly string[];
  readonly coveringTestsTruncated: boolean;
  readonly failingTests: readonly string[] | null;
  readonly failingTestsComplete: boolean | null;
  /** Wall time of the deciding run (`timing` only: never in the deterministic part). */
  readonly durationMs: number;
  /** Run because every selected mutant of its line was caught (PR-3A-12). */
  readonly escalated?: boolean;
}

/** A finding the execution raises because the change made the run unmeasurable (R-PM4). */
export interface UnmeasurableFinding {
  readonly rule: "T08";
  readonly subRule: "unmeasurable";
  readonly severity: "error";
  /** The changed file that caused it (a manifest, lockfile, version file). */
  readonly file: string;
  readonly message: string;
}

/** Why execution stopped without a score. `errorClass` follows the cause (R-PM4). */
export interface ExecutionError {
  readonly code: string;
  readonly message: string;
  readonly hint: string;
  readonly errorClass: "repo" | "environment" | "internal";
  /** Extra lines for the error output: failing test ids, env diagnostics (names only). */
  readonly details: readonly string[];
  readonly finding: UnmeasurableFinding | null;
  /**
   * Every test behind a red (WF-E306) or flaky (WF-E314) baseline, ids only (D2-M1): the report's
   * `failingTests` (first 10) and `failingTestCount` come from here, not from `details`.
   */
  readonly failingTests?: readonly string[];
}

export interface RunnerInfo {
  /** Repo-relative package dir (`""` = root). */
  readonly package: string;
  readonly runner: "vitest" | "jest" | "pytest" | "cmd";
  readonly version: string | null;
}

export interface ExecutionSummary {
  /** Keyed by mutant id; only executed or execution-decided mutants are present. */
  readonly mutants: ReadonlyMap<string, MutantExecution>;
  readonly canaries: { readonly count: number; readonly passed: number };
  /**
   * Text canaries whose results were kept, over the whole run (PE-53; a dropped escalation
   * wave's never count): 0 with breaks run means no test that reads a line's source was checked
   * by a canary (WF-W220). Absent where a caller builds a summary.
   */
  readonly textCanaries?: number;
  readonly baseline: {
    readonly runs: number;
    readonly tests: number;
    /** Test files kept for every site because the probe changed their outcome. */
    readonly interference: readonly string[];
  };
  readonly runners: readonly RunnerInfo[];
  /** Test processes the run started (baseline, mutants, canaries); 0 when it stopped before any. */
  readonly testProcesses: number;
  /** Workers (sandboxes) the run used; 0 when nothing ran. Memory-dependent: timing only. */
  readonly workers: number;
  /** The concurrency setting resolved from CPUs alone (deterministic, for `run.concurrency`). */
  readonly concurrency: number;
  /** `invalid/not-loaded` count (02 §2.8 row 15). */
  readonly anomalies: number;
  /** The global deadline stopped some mutants (`summary.incomplete`). */
  readonly incomplete: boolean;
  readonly error: ExecutionError | null;
  /** WF-W notices and plain warnings for the human output. */
  readonly warnings: readonly string[];
  /** Escalation waves planned and dropped, for the WF-W210 wording; absent when none was. */
  readonly droppedWaves?: ReadonlyArray<{
    readonly breaks: number;
    readonly lines: number;
    readonly why: "time" | "canary" | "no-site";
  }>;
  readonly noBail: boolean;
  /** Wall times, ms (non-deterministic: `timing` only). */
  readonly timing: {
    readonly seedMs: number;
    readonly baselineMs: number;
    readonly mutantsMs: number;
    readonly totalMs: number;
  };
}

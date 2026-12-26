/**
 * results.json in the read-only job: cleared first, written last, bound to the step (P7-15, the
 * Phase 7 review's B1).
 *
 * - The step that may write results (precheck, analyze) moves `$RUNNER_TEMP/wouldfail/` aside
 *   before it reads its inputs, so nothing an earlier step or a planted file left there survives
 *   to the upload. A symlink is moved, never followed.
 * - Every way the step ends writes results.json once: the report, or an error report built from
 *   the error, a signal or a crash. A run that ends without a report is never silent.
 * - Each step draws a nonce, `<run id>.<run attempt>.<32 hex>`, holds it in memory only, and
 *   writes it into `run.nonce` and the `run-nonce` output together with the file, after its last
 *   child has exited. The templates pass that output to report and badge, which accept only a
 *   results.json that carries the same nonce. A file planted by the PR's code never has it.
 */
import type { ConfigValue } from "../config/schema.ts";
import { WouldfailError } from "../core/errors.ts";
import type { ReportErrorClass, ReportV1 } from "../core/report-types.ts";
import { buildReport, reportSettings } from "../report/index.ts";
import { RESULTS_DIR, RESULTS_FILE } from "./artifact.ts";
import { writeOutputs } from "./commands.ts";
import type { ScopeOutcome } from "./engine.ts";
import type { ActionIo, StepSignal } from "./io.ts";

const SHA = /^[0-9a-f]{40}$/;
const ZERO = "0".repeat(40);
export const NONCE_PATTERN = /^([0-9]{1,20})\.([0-9]{1,10})\.[0-9a-f]{32}$/;

/** Exit codes of a step a signal stopped, as for the CLI (`EXIT_CODES`). */
export const SIGNAL_EXIT: Readonly<Record<StepSignal, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

/** What the error report says about the run, filled in as the step learns it. */
export interface StepFacts {
  baseSha: string | null;
  headSha: string | null;
  mode: "gate" | "observe";
  failOn: "fail" | "warn";
}

/** `<run id>.<run attempt>.<32 hex>`; the run parts are `0` outside a runner. */
export function drawNonce(io: Pick<ActionIo, "env" | "randomBytes">): string {
  const id = io.env["GITHUB_RUN_ID"] ?? "";
  const attempt = io.env["GITHUB_RUN_ATTEMPT"] ?? "";
  return [
    /^[0-9]{1,20}$/.test(id) ? id : "0",
    /^[0-9]{1,10}$/.test(attempt) ? attempt : "0",
    io.randomBytes(16).toString("hex"),
  ].join(".");
}

/**
 * Whether `nonce` is the expected one for this run: the analyze step's output, passed through the
 * workflow, for the run the report or badge job belongs to. Null when it matches; else the reason.
 */
export function nonceProblem(
  report: ReportV1,
  expected: string | null,
  runId: string,
): string | null {
  if (expected === null) {
    return "the workflow passed no run-nonce from the analyze job";
  }
  const parts = NONCE_PATTERN.exec(expected);
  if (parts === null || parts[1] !== runId) {
    return "the run-nonce input is not one of this workflow run's";
  }
  return report.run.nonce === expected ? null : "results.json was not written by this run's step";
}

/** The class an error is gated and reported by. */
export function classOf(error: WouldfailError): ReportErrorClass {
  const cls = error.errorClass;
  return cls === "repo" || cls === "environment" || cls === "usage" ? cls : "internal";
}

const ENVIRONMENT = () => ({
  node: `node ${process.version.replace(/^v/, "")}`,
  python: null,
  pythonVersion: null,
  platform: `${process.platform}-${process.arch}`,
  packages: [],
});
const NO_TIME = {
  totalMs: 0,
  phases: { scope: 0, generate: 0, sandbox: 0, baseline: 0, mutants: 0, report: 0 },
};

/**
 * The precheck's report when it stops the job (m5): its tamper findings and verdict `fail`, so the
 * PR comment names what stopped the run. Nothing was generated or run.
 */
export function precheckReport(outcome: ScopeOutcome, startedAt: string): ReportV1 {
  const { analysis } = outcome;
  return buildReport({
    context: "action",
    settings: reportSettings(analysis.config.values, "action"),
    range: analysis.range,
    policySource: analysis.config.policySource,
    concurrency: 1,
    environment: ENVIRONMENT(),
    scope: analysis.scope,
    generation: null,
    execution: null,
    tamper: outcome.findings,
    tamperIncludesScopeFindings: true,
    errors: [],
    startedAt,
    timing: NO_TIME,
  }).report;
}

/** A schema-valid report for a step that measured nothing (verdict `error`). */
export function errorReport(error: WouldfailError, facts: StepFacts, startedAt: string): ReportV1 {
  const values = new Map<string, ConfigValue>([
    ["mode", facts.mode],
    ["failOn", facts.failOn],
  ]);
  const sha = (value: string | null) => (value !== null && SHA.test(value) ? value : ZERO);
  return buildReport({
    context: "action",
    settings: reportSettings(values, "action"),
    range: {
      input: null,
      kind: "merge-base",
      base: sha(facts.baseSha),
      head: sha(facts.headSha),
      defaultBranch: null,
    },
    policySource: "base",
    concurrency: 1,
    environment: ENVIRONMENT(),
    scope: {
      files: [],
      skipped: [],
      deleted: [],
      findings: [],
      capExceeded: null,
      unmeasurable: [],
    },
    generation: null,
    execution: null,
    tamper: [],
    errors: [
      { code: error.code, message: error.message, hint: error.hint, errorClass: classOf(error) },
    ],
    startedAt,
    timing: NO_TIME,
  }).report;
}

/** The error a signal leaves: nothing was measured, and the step fails in every mode. */
export function interruptedError(signal: StepSignal): WouldfailError {
  return new WouldfailError(
    "WF-E325",
    `run interrupted by ${signal} before it finished; nothing was measured. A cancelled job ends this way, and so does a test or a script in this change that signals wouldfail`,
  );
}

/**
 * The results side of one precheck or analyze step. Created before the inputs are read. Every
 * failure path ends in exactly one `write` or `fail`; only a clean precheck and a WF-W203 skip
 * leave no results.
 */
export class ResultsStep {
  readonly nonce: string;
  readonly facts: StepFacts = { baseSha: null, headSha: null, mode: "gate", failOn: "fail" };
  private readonly io: ActionIo;
  private readonly startedAt: string;
  private written = false;
  private caught: StepSignal | null = null;
  private release: (() => void) | null = null;

  constructor(io: ActionIo) {
    this.io = io;
    this.nonce = drawNonce(io);
    this.startedAt = new Date(io.clock.now()).toISOString();
    this.clear();
    this.release =
      io.trap?.install({
        onSignal: (signal) => {
          this.caught ??= signal;
        },
        onFatal: (error) => this.crash(error),
      }) ?? null;
  }

  /** The first signal that reached the step, if any. */
  get signal(): StepSignal | null {
    return this.caught;
  }

  get done(): boolean {
    return this.written;
  }

  private dir(): string | null {
    const temp = this.io.env["RUNNER_TEMP"] ?? "";
    return temp.startsWith("/") ? `${temp.replace(/\/+$/, "")}/${RESULTS_DIR}` : null;
  }

  /** Moves whatever is at `$RUNNER_TEMP/wouldfail` aside (a symlink itself, not its target). */
  private clear(): void {
    const dir = this.dir();
    if (dir !== null && this.io.fs.lstat(dir) !== null) {
      this.io.fs.rename(dir, `${dir}.stale-${this.io.randomBytes(8).toString("hex")}`);
    }
  }

  /** Writes results.json (stamped with the nonce) and the `run-nonce` output, once. */
  write(report: ReportV1): void {
    if (this.written) {
      return;
    }
    this.written = true;
    const stamped: ReportV1 = { ...report, run: { ...report.run, nonce: this.nonce } };
    const dir = this.dir();
    if (dir !== null) {
      this.clear();
      this.io.fs.mkdirp(dir);
      if (this.io.fs.lstat(dir)?.kind !== "dir") {
        throw new WouldfailError(
          "WF-E401",
          "internal error: the results directory is not a directory",
        );
      }
      const part = `${dir}/.${RESULTS_FILE}.${this.io.randomBytes(8).toString("hex")}`;
      this.io.fs.writeFile(part, `${JSON.stringify(stamped, null, 2)}\n`);
      this.io.fs.rename(part, `${dir}/${RESULTS_FILE}`);
    }
    writeOutputs(this.io.env, this.io.fs, this.io.randomBytes, [["run-nonce", this.nonce]]);
  }

  /** Started at, ISO-8601 UTC. */
  get started(): string {
    return this.startedAt;
  }

  /** Writes the error report for `error` unless results were already written. */
  fail(error: WouldfailError): void {
    this.write(errorReport(error, this.facts, this.startedAt));
  }

  /** Last resort for an uncaught error or rejection: error results, then the exit code. */
  private crash(error: unknown): number {
    const wrapped =
      error instanceof WouldfailError
        ? error
        : new WouldfailError(
            "WF-E401",
            `internal error: ${error instanceof Error ? error.message : String(error)}`,
          );
    try {
      this.fail(wrapped);
      this.io.stderr(`wouldfail: error ${wrapped.code}: ${wrapped.message}\n`);
    } catch {
      // Nothing more can be done; the exit code still fails the step.
    }
    return wrapped.exitCode;
  }

  close(): void {
    this.release?.();
    this.release = null;
  }
}

/**
 * Mutant status from one run (02 §2.8 rows 8-16, as amended by R-PM1, P4-W2, M-08, premortem
 * B1 and m5). Rows 1-6 (syntax, bytecode, config equivalence, inline ignore, no candidates, not
 * reached) are decided before anything runs. Evaluated top to bottom; the first match wins.
 *
 * Nothing here can turn "no evidence" into `survived`: survival needs a parsed results file, at
 * least one test that passed (or that passed at baseline and skipped itself under the mutant,
 * P4-W2) and load proof. Everything else that is not a proven kill is `invalid`, and every
 * runtime `invalid` reason counts toward WF-E309.
 */
import { CONTENTION_PATTERN } from "../core/contention.ts";
import type { MutantStatus } from "../core/mutant-types.ts";
import type { Classified, RunMode, RunObservation, TestResult } from "../core/run-types.ts";

/** Runtime `invalid` reasons: all count toward WF-E309 (R-PM1). */
export const RUNTIME_INVALID = [
  "not-loaded",
  "failed-without-load",
  "crash-before-load",
  "unstable-kill",
  "no-tests-ran",
  "no-results",
  "inconsistent",
] as const;

export type RuntimeInvalidReason = (typeof RUNTIME_INVALID)[number];

export function isRuntimeInvalid(reason: string | null): boolean {
  return (RUNTIME_INVALID as readonly (string | null)[]).includes(reason);
}

export interface ClassifyInput {
  readonly observation: RunObservation;
  readonly mode: RunMode;
  /** Test ids that passed in the baseline (P4-W2: a later skip is not an escape). */
  readonly baselinePassed: ReadonlySet<string>;
  /** --no-bail: record every failing test. */
  readonly noBail: boolean;
  /**
   * N-PM-15 cross-check: the selected tests that passed at baseline. A results file that lacks
   * any of them cannot prove survival (`invalid/inconsistent`).
   */
  readonly expected?: ReadonlySet<string>;
  /**
   * The package's baseline already failed for obsolete snapshots alone, so a run that fails for
   * nothing else is no crash. Without them at baseline, the mutant made them obsolete: that stays
   * a crash, as the runner did notice it.
   */
  readonly obsoleteAtBaseline?: boolean;
}

const failingOf = (tests: readonly TestResult[]) =>
  tests.filter((t) => t.outcome === "failed" || t.outcome === "xpassed");

function result(
  status: MutantStatus,
  statusReason: string | null,
  extra: Partial<Omit<Classified, "status" | "statusReason">> = {},
): Classified {
  return {
    status,
    statusReason,
    killedBy: extra.killedBy ?? null,
    failureMessage: extra.failureMessage ?? null,
    failingTests: extra.failingTests ?? null,
  };
}

function crashLabel(obs: RunObservation): string {
  return obs.signal !== null ? `<crash:${obs.signal}>` : `<crash:exit ${obs.status ?? "?"}>`;
}

/** `cmd` mode (FR-26, premortem m5): exit status only; kills are labelled `cmd-exit`. */
function classifyCmd(obs: RunObservation): Classified {
  const loaded = obs.loaded ?? true;
  if (obs.status === 0) {
    return loaded ? result("survived", null) : result("invalid", "not-loaded");
  }
  if (!loaded) {
    return result("invalid", obs.signal === null ? "failed-without-load" : "crash-before-load");
  }
  return result("killed", "cmd-exit");
}

export function classifyRun(input: ClassifyInput): Classified {
  const { observation: obs } = input;
  // Row 8: the deadline or an interrupt stopped it.
  if (obs.aborted) {
    return result("not-run", "aborted");
  }
  // Row 9: timeout (the caller already re-ran the first timeout with 2T) or a resource cap.
  if (obs.resourceLimit) {
    return result("timeout", "resource-limit");
  }
  if (obs.timedOut) {
    return result("timeout", null);
  }
  if (input.mode === "cmd") {
    return classifyCmd(obs);
  }
  const loaded = obs.loaded ?? true;
  const results = obs.results;
  if (results === null) {
    // Row 15a (R-PM1): a clean exit with no results file is never evidence of survival.
    if (obs.status === 0 && obs.signal === null) {
      return result("invalid", "no-results");
    }
    // Row 12 / 13: the process died without results.
    return loaded
      ? result("killed", "crash", { killedBy: crashLabel(obs) })
      : result("invalid", "crash-before-load");
  }
  const failing = failingOf(results.tests);
  const firstFailure = failing[0];
  const failingTests = input.noBail ? [...new Set(failing.map((t) => t.id))].sort() : null;
  if (firstFailure !== undefined) {
    // Row 10 / 13.
    return loaded
      ? result("killed", "test-failed", {
          killedBy: firstFailure.id,
          failureMessage: firstFailure.message,
          failingTests,
        })
      : result("invalid", "failed-without-load", { failingTests });
  }
  const fileError = results.fileErrors[0];
  if (fileError !== undefined) {
    // Row 11 / 13: the mutated code ran and threw at import, or never ran.
    return loaded
      ? result("killed", "load-error", {
          killedBy: `${fileError.file}::<load>`,
          failureMessage: fileError.message,
          failingTests,
        })
      : result("invalid", "failed-without-load", { failingTests });
  }
  const passed = results.tests.filter(
    (t) =>
      t.outcome === "passed" ||
      t.outcome === "xfailed" ||
      (t.outcome === "skipped" && input.baselinePassed.has(t.id)),
  );
  if (passed.length === 0) {
    // Row 16.
    return result("invalid", "no-tests-ran", { failingTests });
  }
  const known = input.obsoleteAtBaseline === true && results.obsoleteOnly === true;
  if (obs.status !== 0 && obs.status !== null && !known) {
    // Results say all passed but the runner failed: a crash after the tests (exit handlers,
    // reporters). Same rule as row 12 / 13.
    return loaded
      ? result("killed", "crash", { killedBy: crashLabel(obs), failingTests })
      : result("invalid", "crash-before-load", { failingTests });
  }
  if (obs.signal !== null) {
    return loaded
      ? result("killed", "crash", { killedBy: crashLabel(obs), failingTests })
      : result("invalid", "crash-before-load", { failingTests });
  }
  // Row 14 / 15.
  if (!loaded) {
    return result("invalid", "not-loaded");
  }
  const seen = new Set(results.tests.map((t) => t.id));
  for (const id of input.expected ?? []) {
    if (!seen.has(id)) {
      return result("invalid", "inconsistent", { failingTests });
    }
  }
  return result("survived", null, { failingTests });
}

/** M-08: kill reasons and failure messages that get one serial re-run in a quiet worker. */
// Node's codes and the errno texts Python (and libc) print for the same conditions, plus
// SQLite's lock messages, kept once in core/contention.ts. A match only earns one serial re-run
// at 2T; it never decides a status.
const SUSPICIOUS_MESSAGE = CONTENTION_PATTERN;
const SUSPICIOUS_REASONS = new Set(["crash", "timeout", "resource-limit", "load-error"]);

/**
 * True when a kill must be confirmed by one serial re-run (PLAN §4.1 M-08), or when it was
 * observed in a sandbox that started dirty (premortem M1). Plain assertion kills are not re-run.
 */
export function needsConfirmation(
  classified: Classified,
  context: {
    readonly startedDirty: boolean;
    readonly output: string;
    readonly contention?: boolean;
  },
): boolean {
  const caught = classified.status === "killed" || classified.status === "timeout";
  if (!caught) {
    return false;
  }
  if (context.startedDirty) {
    return true;
  }
  const reason = classified.statusReason ?? (classified.status === "timeout" ? "timeout" : "");
  if (SUSPICIOUS_REASONS.has(reason)) {
    return true;
  }
  // The tail's own flag covers markers in output the kept tail no longer holds.
  return (
    context.contention === true ||
    SUSPICIOUS_MESSAGE.test(`${classified.failureMessage ?? ""}\n${context.output}`)
  );
}

/** A first run stopped at T with nothing else wrong (not a resource cap). */
export const isPlainTimeout = (c: Classified): boolean =>
  c.status === "timeout" && c.statusReason === null;

/**
 * The result of a confirmation re-run (M-08 as amended by P4-D7 and P4-D10). A re-run that is
 * caught confirms the kill: a plain first timeout reports what the re-run saw, any other kill
 * stays as it was. A re-run that passes with load proof is `survived`: the tests passed with the
 * mutant present, so survived is the truth and it counts against the score (`survived-after-
 * timeout` or `survived-after-contention`). Only a re-run that proves nothing is excluded: a
 * plain timeout keeps the re-run's own reason, any other kill is `invalid/unstable-kill`. So a
 * test that prints a contention message, or times out, on purpose gains a serial re-run and
 * nothing else: it can no longer drop its own survivors from the score.
 */
export function confirmKill(first: Classified, rerun: Classified): Classified {
  const caught = rerun.status === "killed" || rerun.status === "timeout";
  if (isPlainTimeout(first)) {
    return rerun.status === "survived"
      ? { ...rerun, statusReason: "survived-after-timeout" }
      : rerun;
  }
  if (caught) {
    return first;
  }
  return rerun.status === "survived"
    ? { ...rerun, statusReason: "survived-after-contention" }
    : result("invalid", "unstable-kill");
}

/**
 * The canary pass condition (R-PM1): `survived` with load proof, at least one passed test and a
 * parsed results file. Anything else fails the run with WF-E312.
 */
export function canaryPassed(
  classified: Classified,
  observation: RunObservation,
  mode: RunMode = "runner",
): boolean {
  if (mode === "cmd") {
    // `--cmd` has no results file: survival with load proof is all there is (R-PM1 as far as it
    // can apply).
    return classified.status === "survived" && observation.loaded === true;
  }
  return (
    classified.status === "survived" &&
    observation.results !== null &&
    observation.loaded === true &&
    observation.results.tests.some((t) => t.outcome === "passed")
  );
}

export interface IsolationCheck {
  readonly executed: number;
  readonly runtimeInvalid: number;
  /** WF-E309: runtime-invalid > 25% of executed mutants and ≥ 3. */
  readonly unproven: boolean;
}

/** PLAN §4.2 WF-E309 over the executed mutants' statuses and reasons. */
export function isolationCheck(
  executed: ReadonlyArray<{ readonly status: MutantStatus; readonly statusReason: string | null }>,
): IsolationCheck {
  const runtimeInvalid = executed.filter(
    (m) => m.status === "invalid" && isRuntimeInvalid(m.statusReason),
  ).length;
  return {
    executed: executed.length,
    runtimeInvalid,
    unproven: runtimeInvalid >= 3 && runtimeInvalid * 4 > executed.length,
  };
}

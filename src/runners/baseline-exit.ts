/**
 * The runner's own exit status in the baseline, read beside its results. A results file is not
 * enough: vitest writes `success: true` with 0 tests when it crashes at the start, and every
 * runner can fail after its last test passed. A run that exits non-zero with no failing test is
 * never green, with one exception: obsolete snapshots alone. No test failed, and a developer sees
 * exit 0 outside CI mode.
 */
import type { ParsedResults } from "../core/run-types.ts";
import { failingIds } from "./baseline.ts";
import { scrubPaths } from "./run-attempt.ts";
import { type Run, stop } from "./run-context.ts";
import type { RunOneResult } from "./run-one.ts";

export interface BaselineExit {
  readonly status: number | null;
  readonly signal: string | null;
  readonly results: ParsedResults;
  /** The runner printed an unhandled error, which vitest's results leave out. */
  readonly unhandled?: boolean;
}

export type ExitVerdict =
  | { readonly kind: "clean" }
  /**
   * - `crashed`: no test ran at all (WF-E332).
   * - `red`: the tests passed, the runner did not (WF-E306): the project's own CI is red too.
   * - `flaky`: one run ended clean and the other did not (WF-E314).
   */
  | { readonly kind: "crashed" | "red" | "flaky"; readonly at: number };

/** pytest's "no tests ran": honest when nothing was collected, or everything was deselected. */
export const PYTEST_NO_TESTS = 5;

function endedClean(run: BaselineExit, noTests: number | null): boolean {
  if (run.signal !== null) {
    return false;
  }
  return (
    run.status === 0 ||
    (run.results.obsoleteOnly === true && run.unhandled !== true) ||
    (noTests !== null &&
      run.status === noTests &&
      run.results.tests.every((t) => t.outcome === "skipped"))
  );
}

/**
 * Judges the exit of the baseline runs, given in order, after their tests were judged: a run with
 * a failing test has its reason already and is left out. `at` is the run to quote.
 */
export function judgeExits(
  runs: readonly BaselineExit[],
  noTests: number | null = null,
): ExitVerdict {
  const open = runs
    .map((run, at) => ({ run, at, clean: endedClean(run, noTests) }))
    .filter(({ run }) => failingIds(run.results).length === 0);
  const bad = open.find((r) => !r.clean);
  if (bad === undefined) {
    return { kind: "clean" };
  }
  if (open.some((r) => r.clean)) {
    return { kind: "flaky", at: bad.at };
  }
  return { kind: bad.run.results.tests.length === 0 ? "crashed" : "red", at: bad.at };
}

export const exitLabel = (run: Pick<BaselineExit, "status" | "signal">): string =>
  run.signal !== null ? `was killed by ${run.signal}` : `exits with ${run.status ?? "no status"}`;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
/** Lines that say why: a thrown error or its cause, pytest's `Exit:`, obsolete snapshots. */
const TELLING =
  /^(?:Caused by: |\S+\s+)?\S*(?:Error|Exception|Exit|Rejection)\b[^:]{0,40}:\s*\S|\bobsolete\b/;
const MAX_LINES = 3;
const MAX_CHARS = 300;

/** What the runner printed about its own failure: at most three lines, the telling ones first. */
export function runnerSaid(output: string): string[] {
  const lines = output
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
  const telling = [...new Set(lines.filter((line) => TELLING.test(line)))];
  return (telling.length > 0 ? telling.slice(0, MAX_LINES) : lines.slice(-MAX_LINES)).map((line) =>
    line.slice(0, MAX_CHARS),
  );
}

/** The two baseline runs with what `judgeExits` needs; `output` is what the runner printed. */
export interface EndedRun {
  readonly results: ParsedResults | null;
  readonly result: RunOneResult;
}

/** vitest's own heading, printed by the reporter the baseline adds. */
const UNHANDLED = /\bUnhandled (?:Errors?|Rejection)\b/;
const printed = ({ result: { outcome: o } }: EndedRun): string =>
  `${o.stdoutTail.toString("utf8")}\n${o.stderrTail.toString("utf8")}`;

/**
 * A baseline that exits non-zero without a failing test is never green (coordinator, 2026-12-25):
 * a runner that crashed before any test is WF-E332, one that fails although every test passes is a
 * red baseline, and one that does so in one run of two is flaky. Called once the tests are judged.
 */
export function checkExits(
  run: Run,
  runs: ReadonlyArray<EndedRun | null>,
  noTests: number | null = null,
): void {
  const ended = runs.flatMap((r) => (r === null || r.results === null ? [] : [r]));
  const exits = ended.map(
    (r): BaselineExit => ({
      status: r.result.outcome.status,
      signal: r.result.outcome.signal,
      results: r.results as ParsedResults,
      unhandled: UNHANDLED.test(printed(r)),
    }),
  );
  const verdict = judgeExits(exits, noTests);
  if (verdict.kind === "clean") {
    return;
  }
  const how = exitLabel(exits[verdict.at] as BaselineExit);
  const output = run.redact(printed(ended[verdict.at] as EndedRun));
  const details = runnerSaid(scrubPaths(run, output)).map(
    (line) => `the test runner said: ${line}`,
  );
  if (verdict.kind !== "crashed" && UNHANDLED.test(output)) {
    details.push(
      "wouldfail reads vitest's config file, not the flags in a package script: if your script passes `--dangerouslyIgnoreUnhandledErrors`, set `dangerouslyIgnoreUnhandledErrors: true` under `test` in the config",
    );
  }
  if (verdict.kind === "crashed") {
    stop(
      "WF-E332",
      `the test runner ${how} on unmodified code before it ran any test`,
      "run the related tests yourself (`npx vitest run`, `npx jest` or `pytest`) and fix what the runner reports; `wouldfail --keep-sandbox` keeps the copy it ran in",
      "repo",
      details,
    );
  }
  if (verdict.kind === "flaky") {
    stop(
      "WF-E314",
      `the two baseline runs disagree: in one of them the test runner ${how}, although no test failed`,
      "make the tests deterministic, then run again",
      "repo",
      details,
    );
  }
  stop(
    "WF-E306",
    `every test passes on unmodified code, but the test runner ${how}`,
    "make your own test command exit with 0: fix the error the runner reports; if it reports obsolete snapshots as well, remove them with `-u`",
    "repo",
    details,
  );
}

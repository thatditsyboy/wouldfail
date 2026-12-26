/**
 * One run of a mutated or canary file and its report fields (02 §2.7, §2.8; premortem M1).
 */

import type { MutantRecord } from "../core/mutant-types.ts";
import type { Classified, MutantExecution, RunObservation } from "../core/run-types.ts";
import { MID_MUTANT, pauseMidMutant } from "../core/test-faults.ts";
import { reportMessage } from "../env/redact.ts";
import type { Sandbox } from "../sandbox/space.ts";
import type { Selection } from "./baseline.ts";
import { argvInput, jsMutantArgv, type ProbedFile, readResults } from "./js-package.ts";
import { moduleCacheOf, requireCacheOff, stageCacheOff } from "./module-cache.ts";
import {
  type Job,
  observation,
  proofPath,
  type Run,
  relativeTests,
  resultRoots,
  spawnRunner,
} from "./run-context.ts";

const MAX_COVERING = 20;

export interface Planned {
  readonly mutant: MutantRecord;
  readonly selection: Selection;
  readonly timeoutMs: number;
}

export interface Attempt {
  readonly classified: Classified;
  readonly observation: RunObservation;
}

/** One file a run executes in place of the original. */
export interface Write {
  readonly file: ProbedFile;
  readonly bytes: Buffer;
}

/** One run of a mutant: the mutated file, then the sandbox restored (premortem M1). */
export function runMutantOnce(
  run: Run,
  job: Job,
  sandbox: Sandbox,
  file: ProbedFile,
  bytes: Buffer,
  planned: Planned,
  timeoutMs: number,
  baselinePassed: ReadonlySet<string>,
): Promise<Attempt> {
  return runAttempt(run, job, sandbox, [{ file, bytes }], planned, timeoutMs, baselinePassed);
}

/**
 * One run of the given files (a mutant, or a canary that may edit several files) in `sandbox`,
 * then every file restored with its next unique mtime and the sandbox repaired to its seed.
 * Mutant and canary runs are built the same way, so a test cannot tell them apart by their
 * environment or argv shape (PLAN §3.6.21, P3-W1).
 */
export async function runAttempt(
  run: Run,
  job: Job,
  sandbox: Sandbox,
  writes: readonly Write[],
  planned: Planned,
  timeoutMs: number,
  baselinePassed: ReadonlySet<string>,
): Promise<Attempt> {
  const { fs } = run.deps;
  const load = proofPath(run, sandbox, job, "");
  const outputFile = `${run.space.out}/${run.hex()}.json`;
  const cacheDir = `${run.space.cache}/${sandbox.index}`;
  for (const w of writes) {
    sandbox.writer?.write(w.file.path, w.bytes);
  }
  if (run.deps.fault === MID_MUTANT && writes.length > 0) {
    await pauseMidMutant(run.deadline.signal);
  }
  const argv =
    job.resolved === null
      ? []
      : jsMutantArgv(
          argvInput(
            job.resolved,
            outputFile,
            cacheDir,
            run.sequencer,
            moduleCacheOf(fs, job.resolved),
          ),
          relativeTests(job.pkg, planned.selection.tests),
          !run.input.settings.noBail,
        );
  const extra = { [run.env.load]: load.rel };
  stageCacheOff(fs, job.resolved, outputFile, cacheDir);
  const result = await spawnRunner(run, sandbox, job, argv, extra, timeoutMs);
  const loaded = fs.lstat(load.abs) !== null;
  fs.remove(load.abs);
  const read =
    job.cmd === null
      ? readResults(fs, outputFile, resultRoots(sandbox))
      : { results: null, problem: null };
  requireCacheOff(run.deps, job.resolved, outputFile, read.results !== null, result);
  const obs = observation(run, result, read, loaded);
  const classified = run.deps.classifier.classify({
    observation: obs,
    mode: job.cmd === null ? "runner" : "cmd",
    baselinePassed,
    noBail: run.input.settings.noBail,
    expected: expectedTests(planned, baselinePassed),
    obsoleteAtBaseline: run.obsoleteSnapshots.has(job.pkg),
  });
  return { classified, observation: obs };
}

/** The selected tests that passed at baseline: a survivor's results must list them all. */
function expectedTests(planned: Planned, baselinePassed: ReadonlySet<string>): Set<string> {
  const files = new Set(planned.selection.tests);
  return new Set([...baselinePassed].filter((id) => files.has(id.slice(0, id.indexOf("::")))));
}

/** A first run stopped at T with nothing else wrong (not a resource cap): M-08 re-runs it. */
export const isPlainTimeout = (c: Classified): boolean =>
  c.status === "timeout" && c.statusReason === null;

export function execution(
  run: Run,
  planned: Planned,
  classified: Classified,
  durationMs: number,
  timedOutTwice: boolean,
): MutantExecution {
  const noBail = run.input.settings.noBail;
  const covering = planned.selection.coveringTests;
  const message = classified.failureMessage;
  return {
    status: classified.status,
    statusReason: classified.statusReason,
    killedBy: classified.killedBy,
    failureMessage: message === null ? null : reportMessage(run.redact, scrubPaths(run, message)),
    tests: planned.selection.tests,
    coveringTests: covering,
    coveringTestsTruncated: !noBail && covering.length > MAX_COVERING,
    failingTests: noBail ? (classified.failingTests ?? []) : null,
    failingTestsComplete: noBail ? !timedOutTwice : null,
    durationMs,
  };
}

/**
 * No absolute path in any report (R13, SEC-44): sandbox and repo paths become repo-relative, the
 * home directory `~`, and any other run root a neutral `<sandbox>`. The run's redactor goes
 * first (TC-SEC-124), on the whole text, before anything cuts or splits it.
 */
export function scrubPaths(run: Run, text: string): string {
  let out = run.redact(text);
  for (const sandbox of run.space.sandboxes) {
    out = out.split(`${sandbox.dir}/`).join("").split(sandbox.root).join("<sandbox>");
  }
  out = out.split(`${run.input.repo}/`).join("").split(run.space.control).join("<sandbox>");
  const home = run.deps.parentEnv["HOME"];
  return home !== undefined && home.length > 1 ? out.split(home).join("~") : out;
}

export function notRun(reason: string, status: "not-run" | "invalid" = "not-run"): Classified {
  return { status, statusReason: reason, killedBy: null, failureMessage: null, failingTests: null };
}

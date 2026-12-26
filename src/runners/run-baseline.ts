/**
 * The baseline (02 §2.6 as amended by R10, R11, R-PM7, OQ-14, M-09): run 1 is the fused
 * instrumented run, run 2 one pristine run of the same tests, one after the other in s0 with only
 * the instrumented files restored between them (same tests, TMPDIR and cwd, so a test that
 * changes between invocations shows as a disagreement, N-B6-1). The global deadline covers both
 * (WF-E307 `baseline exceeded deadline`); the 10-minute cap is WF-E317.
 */
import type { ParsedResults } from "../core/run-types.ts";
import { envDiagnostic } from "../env/allowlist.ts";
import { BASELINE_CAP_MS } from "../exec/limits.ts";
import type { BeforeRunOptions, Sandbox } from "../sandbox/space.ts";
import { type Hit, judgeBaseline, judgeInterference, parseHits } from "./baseline.ts";
import {
  type BaselineAdvice,
  baselineDetails,
  jsReaching,
  jsRerun,
  reachNote,
} from "./baseline-advice.ts";
import { checkExits } from "./baseline-exit.ts";
import {
  argvInput,
  instrumentedFiles,
  jsBaselineArgv,
  type ProbePlanResult,
  readResults,
} from "./js-package.ts";
import { moduleCacheOf, requireCacheOff, stageCacheOff } from "./module-cache.ts";
import { scrubPaths } from "./run-attempt.ts";
import {
  ExecutionStop,
  INTERRUPTED,
  type Job,
  proofPath,
  type Run,
  relativeTests,
  resultRoots,
  spawnRunner,
  stop,
} from "./run-context.ts";
import type { RunOneResult } from "./run-one.ts";

export interface BaselineOutcome {
  /** The pristine run's results: the reference for skips (P4-W2) and durations. */
  readonly results: ParsedResults;
  readonly hits: readonly Hit[];
  readonly interference: readonly string[];
  readonly wallMs: number;
  readonly runs: number;
  /**
   * Each file's faster duration over the baseline runs that gave results: what the canary reserve
   * forecasts with, so one slow sample (a busy machine, or a test that sleeps in one run kind)
   * cannot inflate it. The planned timeouts keep using `results` (the safe, slower side).
   */
  readonly fastestFileMs: ReadonlyMap<string, number>;
}

/** Per file, the smaller duration over the given results. */
export function fastestDurations(
  results: ReadonlyArray<ParsedResults | null | undefined>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of results) {
    for (const [file, ms] of r?.fileDurations ?? []) {
      const seen = out.get(file);
      out.set(file, seen === undefined ? ms : Math.min(seen, ms));
    }
  }
  return out;
}

interface OneRun {
  readonly results: ParsedResults | null;
  readonly hits: Hit[];
  readonly result: RunOneResult;
}

/** One baseline run in `sandbox`; instrumented when `instrumented` is given. */
async function baselineRun(
  run: Run,
  sandbox: Sandbox,
  job: Job,
  plan: ProbePlanResult,
  instrumented: ReadonlyMap<string, Buffer> | null,
  options: BeforeRunOptions = {},
): Promise<OneRun> {
  const { fs } = run.deps;
  // Relative to the child's cwd and inside the sandbox root: no env value names the control root.
  const hits = proofPath(run, sandbox, job, ".ndjson");
  const outputFile = `${run.space.out}/${run.hex()}.json`;
  const cacheDir = `${run.space.cache}/${sandbox.index}`;
  for (const [path, bytes] of instrumented ?? []) {
    sandbox.writer?.write(path, bytes);
  }
  const argv =
    job.resolved === null
      ? []
      : jsBaselineArgv(
          argvInput(
            job.resolved,
            outputFile,
            cacheDir,
            run.sequencer,
            moduleCacheOf(fs, job.resolved),
          ),
          relativeTests(job.pkg, [...plan.files.keys()]),
          run.baselineWorkers,
        );
  const remaining = Math.min(
    BASELINE_CAP_MS,
    Math.max(1, run.input.deadline - run.deps.monotonic()),
  );
  // Phase 3 watchdog follow-up: a decoy of the load variable, same name and value shape as in a
  // mutant run, in both baseline runs, so the pristine run's env is no longer the only one with a
  // single random variable. Nothing reads it; the file it names is never created by wouldfail.
  // (A test can still tell run kinds apart by what the proof files hold after import: those are
  // written by code under test, in its own process.)
  const decoy = proofPath(run, sandbox, job, "");
  const extra = {
    [run.env.load]: decoy.rel,
    ...(instrumented === null ? {} : { [run.env.hits]: hits.rel }),
  };
  stageCacheOff(fs, job.resolved, outputFile, cacheDir);
  const result = await spawnRunner(run, sandbox, job, argv, extra, remaining, options);
  fs.remove(decoy.abs);
  const read = readResults(fs, outputFile, resultRoots(sandbox));
  requireCacheOff(run.deps, job.resolved, outputFile, read.results !== null, result);
  const parsedHits = parseHits(fs.readFile(hits.abs)?.toString("utf8") ?? "");
  fs.remove(hits.abs);
  return { results: read.results, hits: parsedHits, result };
}

/** `stop` that also carries the test ids behind the error to the report (D2-M1). */
function stopWithTests(
  ids: readonly string[],
  ...[code, message, hint, errorClass, details]: Parameters<typeof stop>
): never {
  const failingTests = ids.filter((id) => !id.startsWith("<"));
  throw new ExecutionStop({
    code,
    message,
    hint,
    errorClass,
    details: details ?? [],
    finding: null,
    failingTests,
  });
}

export function redBaseline(
  run: Run,
  failing: readonly string[],
  output: string,
  results: ParsedResults | null = null,
  advice: BaselineAdvice | null = null,
): never {
  // DX-5: the tests that ran the changed lines first, then the command that re-runs them.
  const details = baselineDetails("failing", failing, advice, (text) => scrubPaths(run, text));
  // N-B6-4: the first failure names what was missing (a gitignored file not copied, a package).
  const first =
    results?.fileErrors[0]?.message ??
    results?.tests.find((t) => t.outcome === "failed")?.message ??
    null;
  if (first !== null && first.trim() !== "") {
    const line = scrubPaths(run, run.redact(first)).replace(/\s+/g, " ").trim().slice(0, 300);
    details.push(`first failure: ${line}`);
  }
  const diag = envDiagnostic(run.dropped, output);
  // Review m3: only when the failing output names a variable the sandbox dropped.
  if (diag?.referenced === true) {
    const which = " that the failing output mentions";
    details.push(
      `the sandbox dropped these env vars${which}: ${diag.names.join(", ")}`,
      `to pass them, add ${diag.configLine} to wouldfail.config.json, or run with ${diag.flags}`,
    );
  }
  return stopWithTests(
    failing,
    "WF-E306",
    `tests fail before any mutation (${failing.length} failing in the sandbox copy${reachNote(failing, advice)})`,
    "fix the failing tests; if they need env vars, add them to `env.pass` or pass `--pass-env NAME`; gitignored files are not copied (`--copy-untracked`)",
    "repo",
    details,
  );
}

/** Deadline, cap and spawn failures of the baseline runs. */
export function checkRuns(run: Run, runs: ReadonlyArray<OneRun | null>): void {
  for (const r of runs) {
    if (r === null) {
      continue;
    }
    if (run.control.signal.aborted) {
      throw new ExecutionStop(INTERRUPTED);
    }
    if (r.result.aborted || run.deadline.expired()) {
      stop(
        "WF-E307",
        "the budget ran out before the baseline finished (baseline exceeded deadline)",
        "raise `--budget` or narrow `include` so fewer tests are related",
        "repo",
      );
    }
    if (r.result.resourceLimit) {
      // Review m3: name the cap instead of "no results from the test runner".
      const cap =
        r.result.limit === "memory"
          ? "2 GiB of memory for its process tree"
          : "512 processes in its process tree";
      stop(
        "WF-E306",
        `the baseline was stopped because the tests went over ${cap}`,
        "reduce what the tests start or hold at once, or narrow `include` so fewer tests run",
        "repo",
      );
    }
    if (r.result.timedOut) {
      stop(
        "WF-E317",
        "the baseline exceeded its 10-minute cap",
        "speed up the related tests or narrow `include`",
        "repo",
      );
    }
    if (r.result.outcome.spawnError !== null) {
      stop(
        "WF-E303",
        `the test runner could not be started (${r.result.outcome.spawnError})`,
        "check that node and the test runner are installed",
        "environment",
      );
    }
  }
}

export function flaky(
  tests: readonly string[],
  message: string,
  advice: BaselineAdvice | null = null,
  scrub: (text: string) => string = (text) => text,
): never {
  return stopWithTests(
    tests,
    "WF-E314",
    `${message}${reachNote(tests, advice)}`,
    "make these tests deterministic, then run again",
    "repo",
    baselineDetails("flaky", tests, advice, scrub),
  );
}

/** Failures only under instrumentation: one more instrumented run decides (R-PM7). */
async function checkInterference(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
  instrumented: ReadonlyMap<string, Buffer>,
  failing: readonly string[],
  adviceFor: (ids: readonly string[]) => BaselineAdvice,
): Promise<readonly string[]> {
  const s0 = run.space.sandboxes[0] as Sandbox;
  const run3 = await baselineRun(run, s0, job, plan, instrumented);
  checkRuns(run, [run3]);
  const check =
    run3.results === null
      ? { kind: "flaky" as const, tests: failing }
      : judgeInterference(failing, run3.results);
  if (check.kind !== "interference") {
    const tests = "tests" in check ? check.tests : failing;
    flaky(
      tests,
      "a baseline failure under instrumentation did not reproduce",
      adviceFor(tests),
      (t) => scrubPaths(run, t),
    );
  }
  run.warnings.push(
    `the probe changed the outcome of ${check.files.join(", ")}; these files run for every mutant of the package`,
  );
  return check.files;
}

export async function runBaseline(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
): Promise<BaselineOutcome> {
  const started = run.deps.monotonic();
  const s0 = run.space.sandboxes[0] as Sandbox;
  const instrumented = instrumentedFiles(plan, { global: run.probeGlobal, hitsEnv: run.env.hits });
  const first = baselineRun(run, s0, job, plan, instrumented);
  run.seedRest();
  const run1 = await first;
  const strict = run.input.settings.strictBaseline && !run1.result.aborted;
  // Run 2 keeps run 1's TMPDIR, and only that (N-B6-1, PE-23).
  const run2 = strict ? await baselineRun(run, s0, job, plan, null, { keepTemp: true }) : null;
  const wallMs = Math.round(run.deps.monotonic() - started);
  checkRuns(run, [run1, run2]);
  const o = run1.result.outcome;
  const output = run.redact(`${o.stdoutTail.toString("utf8")}\n${o.stderrTail.toString("utf8")}`);
  const scrub = (text: string) => scrubPaths(run, text);
  // DX-5: which of the given ids ran a changed line in run 1, and how to re-run them.
  const adviceFor = (ids: readonly string[]): BaselineAdvice => ({
    reaching: jsReaching(
      ids,
      run1.hits,
      [...(run1.results?.tests ?? []), ...(run2?.results?.tests ?? [])],
      s0,
    ),
    rerun: jsRerun(job, [...plan.files.keys()]),
  });
  if (run1.results === null || (run2 !== null && run2.results === null)) {
    const none = ["<no results from the test runner>"];
    redBaseline(run, none, output, null, adviceFor(none));
  }
  const results1 = run1.results as ParsedResults;
  const verdict = judgeBaseline(results1, run2?.results ?? null);
  if (verdict.kind === "red") {
    redBaseline(
      run,
      verdict.failing,
      output,
      run2?.results ?? results1,
      adviceFor(verdict.failing),
    );
  }
  if (verdict.kind === "flaky") {
    const n = verdict.tests.length;
    flaky(
      verdict.tests,
      `the two baseline runs disagree: ${n} test(s) are flaky on unmodified code`,
      adviceFor(verdict.tests),
      scrub,
    );
  }
  checkExits(run, [run1, run2]);
  if ((run2?.results ?? results1).obsoleteOnly === true) {
    run.obsoleteSnapshots.add(job.pkg);
  }
  const interference =
    verdict.kind === "check-interference"
      ? await checkInterference(run, job, plan, instrumented, verdict.failing, adviceFor)
      : [];
  const runs = (run2 === null ? 1 : 2) + (verdict.kind === "check-interference" ? 1 : 0);
  return {
    results: run2?.results ?? results1,
    hits: run1.hits,
    interference,
    wallMs,
    runs,
    fastestFileMs: fastestDurations([results1, run2?.results]),
  };
}

/**
 * `--cmd` baseline (FR-26): the command twice on unmodified code in s0, like run 1 and run 2 of a
 * runner (R10, R-PM7). Both non-zero is a red baseline; one of each is flaky.
 */
export async function runCmdBaseline(
  run: Run,
  job: Job,
): Promise<{ readonly wallMs: number; readonly runs: number }> {
  const started = run.deps.monotonic();
  const s0 = run.space.sandboxes[0] as Sandbox;
  const remaining = () =>
    Math.min(BASELINE_CAP_MS, Math.max(1, run.input.deadline - run.deps.monotonic()));
  // The same decoy as a runner baseline: the load variable a mutant run of the command carries.
  const decoy = () => {
    const path = proofPath(run, s0, job, "");
    return { extra: { [run.env.load]: path.rel }, abs: path.abs };
  };
  const d1 = decoy();
  const first = spawnRunner(run, s0, job, [], d1.extra, remaining());
  run.seedRest();
  const r1 = await first;
  run.deps.fs.remove(d1.abs);
  const strict = run.input.settings.strictBaseline && !r1.aborted;
  // Run 2 keeps run 1's TMPDIR, and only that (N-B6-1, PE-23); a fresh decoy name. The first
  // mutant's beforeRun does the full reset that resetSandbox did here.
  const d2 = decoy();
  const r2 = strict
    ? await spawnRunner(run, s0, job, [], d2.extra, remaining(), { keepTemp: true })
    : null;
  run.deps.fs.remove(d2.abs);
  const wallMs = Math.round(run.deps.monotonic() - started);
  checkRuns(
    run,
    [r1, r2].flatMap((r) => (r === null ? [] : [{ results: null, hits: [], result: r }])),
  );
  const ok = (r: RunOneResult) => r.outcome.status === 0;
  const output = run.redact(
    `${r1.outcome.stdoutTail.toString("utf8")}\n${r1.outcome.stderrTail.toString("utf8")}`,
  );
  if (!ok(r1) && (r2 === null || !ok(r2))) {
    const exited = [`<cmd exited ${r1.outcome.status ?? r1.outcome.signal}>`];
    redBaseline(run, exited, output, null, { reaching: new Set(), rerun: jsRerun(job, []) });
  }
  if (r2 !== null && ok(r1) !== ok(r2)) {
    flaky(
      ["<cmd>"],
      "the two baseline runs of the command disagree on unmodified code",
      { reaching: new Set(), rerun: jsRerun(job, []) },
      (text) => scrubPaths(run, text),
    );
  }
  const runs = r2 === null ? 1 : 2;
  return { wallMs: Math.round(wallMs / runs), runs };
}

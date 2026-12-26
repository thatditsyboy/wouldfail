/**
 * One pytest package (02 §2.6-§2.8 for Python): static candidates from the helper's import graph,
 * the fused baseline (run 1 traced by the plugin's probe, run 2 pristine, a third traced run for
 * suspected interference), per-mutant node-ID selection, canaries first, the mutant pool and the
 * confirmation of suspicious kills. The plugin is staged once per worker before the first spawn
 * and only its settings change between runs.
 */
import type { MutantRecord } from "../core/mutant-types.ts";
import type { MutantExecution, ParsedResults } from "../core/run-types.ts";
import { BASELINE_CAP_MS, mutantTimeoutMs, startupMs } from "../exec/limits.ts";
import { siteKey } from "../lang/py/generate.ts";
import type { BeforeRunOptions, Sandbox } from "../sandbox/space.ts";
import { judgeBaseline, judgeInterference } from "./baseline.ts";
import { type BaselineAdvice, pyReaching, pyRerun } from "./baseline-advice.ts";
import { checkExits, PYTEST_NO_TESTS } from "./baseline-exit.ts";
import {
  byFile,
  isTestFile,
  nodeDurations,
  type PytestJob,
  packagePythonFiles,
  parsedFromPytest,
  pythonPath,
  staticCandidates,
} from "./py-run.ts";
import {
  type PytestResult,
  pluginModuleName,
  pytestArgv,
  selectTests,
  stagePlugin,
  writePluginSettings,
} from "./pytest.ts";
import { type PyContext, pkgDir, pytestAttempt, readPytest } from "./pytest-attempt.ts";
import { escalatePy, runMutantsPy } from "./pytest-pool.ts";
import { type Planned, scrubPaths } from "./run-attempt.ts";
import { checkRuns, flaky, redBaseline, runCmdBaseline } from "./run-baseline.ts";
import type { JobStats } from "./run-context.ts";
import { type Job, noteBaseline, type Run, spawnRunner } from "./run-context.ts";
import { concurrentStartup, fastestFile } from "./startup.ts";

type PyJob = Job & { readonly pytest: PytestJob };

function uncovered(reason: "no-related-tests" | "not-reached"): MutantExecution {
  return {
    status: "uncovered",
    statusReason: reason,
    killedBy: null,
    failureMessage: null,
    tests: [],
    coveringTests: [],
    coveringTestsTruncated: false,
    failingTests: null,
    failingTestsComplete: null,
    durationMs: 0,
  };
}

interface Traced {
  readonly pytest: PytestResult | null;
  readonly parsed: ParsedResults | null;
  readonly result: Awaited<ReturnType<typeof spawnRunner>>;
}

async function baselineRun(
  run: Run,
  job: PyJob,
  plugin: string,
  tests: readonly string[],
  trace: ReadonlyMap<string, readonly number[]> | null,
  options: BeforeRunOptions = {},
): Promise<Traced> {
  const s0 = run.space.sandboxes[0] as Sandbox;
  const out = `${run.space.out}/${run.hex()}.json`;
  writePluginSettings(run.deps.fs, run.space.py, plugin, {
    out,
    trace,
    select: null,
    loaded: null,
    marker: null,
  });
  const argv = pytestArgv({
    python: job.pytest.python,
    testFiles: tests,
    plugin,
    env: job.pytest.run.environment,
    bail: false,
  });
  run.deps.logger.event("phase.done", { phase: "pytest-spawn", argv: argv.join(" ") });
  const remaining = Math.min(
    BASELINE_CAP_MS,
    Math.max(1, run.input.deadline - run.deps.monotonic()),
  );
  const env = { PYTHONPATH: pythonPath(run.deps.fs, pkgDir(s0, job.pkg), run.space.py) };
  const result = await spawnRunner(run, s0, job, argv.slice(1), env, remaining, options);
  const read = readPytest(run, out);
  const parsed =
    read.result === null ? null : parsedFromPytest(read.result, job.pkg, result.outcome.status);
  return { pytest: read.result, parsed, result };
}

interface PyBaseline {
  readonly traced: PytestResult;
  readonly results: ParsedResults;
  readonly interference: readonly string[];
  readonly wallMs: number;
  readonly runs: number;
}

/** DX-5: which of the given ids ran a changed line in run 1, and how to re-run them. */
function pyAdvice(run: Run, job: PyJob, tests: readonly string[], run1: Traced) {
  return (ids: readonly string[]): BaselineAdvice => ({
    reaching: pyReaching(ids, run1.pytest?.hits ?? null),
    rerun: pyRerun(job, run.input.repo, job.pytest.python, tests),
  });
}

/** No results, red or flaky end the run here (WF-E306, WF-E314); the verdict otherwise. */
function judgePy(
  run: Run,
  run1: Traced,
  run2: Traced | null,
  adviceFor: (ids: readonly string[]) => BaselineAdvice,
) {
  const o = run1.result.outcome;
  const output = run.redact(`${o.stdoutTail.toString("utf8")}\n${o.stderrTail.toString("utf8")}`);
  if (run1.parsed === null || run1.pytest === null || (run2 !== null && run2.parsed === null)) {
    const none = ["<no results from pytest>"];
    redBaseline(run, none, output, null, adviceFor(none));
  }
  const results1 = run1.parsed as ParsedResults;
  const verdict = judgeBaseline(results1, run2?.parsed ?? null);
  if (verdict.kind === "red") {
    redBaseline(run, verdict.failing, output, run2?.parsed ?? results1, adviceFor(verdict.failing));
  }
  if (verdict.kind === "flaky") {
    flaky(
      verdict.tests,
      `the two baseline runs disagree: ${verdict.tests.length} test(s) are flaky on unmodified code`,
      adviceFor(verdict.tests),
      (text) => scrubPaths(run, text),
    );
  }
  checkExits(
    run,
    [run1, run2].map((r) => (r === null ? null : { results: r.parsed, result: r.result })),
    PYTEST_NO_TESTS,
  );
  return verdict;
}

async function pyBaseline(
  run: Run,
  job: PyJob,
  plugin: string,
  tests: readonly string[],
  trace: ReadonlyMap<string, readonly number[]>,
): Promise<PyBaseline> {
  const started = run.deps.monotonic();
  const first = baselineRun(run, job, plugin, tests, trace);
  run.seedRest();
  const run1 = await first;
  const wallMs = Math.round(run.deps.monotonic() - started);
  const strict = run.input.settings.strictBaseline && !run1.result.aborted;
  // Run 2 keeps run 1's TMPDIR, and only that (N-B6-1, PE-23).
  const run2 = strict ? await baselineRun(run, job, plugin, tests, null, { keepTemp: true }) : null;
  checkRuns(
    run,
    [run1, run2].flatMap((r) =>
      r === null ? [] : [{ results: null, hits: [], result: r.result }],
    ),
  );
  const adviceFor = pyAdvice(run, job, tests, run1);
  const verdict = judgePy(run, run1, run2, adviceFor);
  const results1 = run1.parsed as ParsedResults;
  const scrub = (text: string) => scrubPaths(run, text);
  let interference: readonly string[] = [];
  if (verdict.kind === "check-interference") {
    const run3 = await baselineRun(run, job, plugin, tests, trace);
    checkRuns(run, [{ results: null, hits: [], result: run3.result }]);
    const check =
      run3.parsed === null
        ? { kind: "flaky" as const, tests: verdict.failing }
        : judgeInterference(verdict.failing, run3.parsed);
    if (check.kind !== "interference") {
      const flakyTests = "tests" in check ? check.tests : verdict.failing;
      flaky(
        flakyTests,
        "a baseline failure under instrumentation did not reproduce",
        adviceFor(flakyTests),
        scrub,
      );
    }
    interference = check.kind === "interference" ? check.files : [];
    run.warnings.push(
      `the probe changed the outcome of ${interference.join(", ")}; these files run for every mutant of the package`,
    );
  }
  const runs = (run2 === null ? 1 : 2) + (verdict.kind === "check-interference" ? 1 : 0);
  return {
    traced: run1.pytest as PytestResult,
    results: run2?.parsed ?? results1,
    interference,
    wallMs,
    runs,
  };
}

/** Selection and timeout per mutant; unreached ones are decided here (02 §2.8 rows 5, 6). */
function planPy(
  run: Run,
  job: PyJob,
  records: readonly MutantRecord[],
  candidates: ReadonlyMap<string, readonly string[]>,
  base: PyBaseline,
  out: Map<string, MutantExecution>,
  concurrentStartupMs: number | null = null,
): Planned[] {
  const s0 = run.space.sandboxes[0] as Sandbox;
  const prefix = job.pkg === "" ? "" : `${job.pkg}/`;
  const durations = nodeDurations(base.results);
  const totalFileMs = [...durations.values()].reduce((a, b) => a + b, 0);
  const interfered = base.traced.items.filter((id) =>
    base.interference.some((f) => id === f || id.startsWith(`${f}::`)),
  );
  const planned: Planned[] = [];
  for (const mutant of records) {
    const rel = mutant.file.slice(prefix.length);
    const files = new Set(candidates.get(rel) ?? []);
    if (files.size === 0) {
      out.set(mutant.id, uncovered("no-related-tests"));
      continue;
    }
    const site = job.pytest.run.sites.get(
      siteKey(mutant.file, mutant.patch.start, mutant.patch.end),
    );
    const reached =
      site === undefined
        ? base.traced.items.filter((id) => files.has(id.slice(0, Math.max(0, id.indexOf("::")))))
        : selectTests({ file: `${s0.dir}/${mutant.file}`, ...site }, base.traced, files);
    const tests = [...new Set([...reached, ...interfered])].sort();
    if (tests.length === 0) {
      out.set(mutant.id, uncovered("not-reached"));
      continue;
    }
    const timeoutMs = mutantTimeoutMs({
      baselineWallMs: base.wallMs,
      totalFileMs,
      baselineWorkers: 1,
      selectedFileMs: tests.reduce((sum, id) => sum + (durations.get(id) ?? 0), 0),
      factor: run.input.settings.timeoutFactor,
      minTimeoutSec: run.input.settings.minTimeoutSec,
      concurrentStartupMs,
    });
    planned.push({ mutant, selection: { tests, coveringTests: tests }, timeoutMs });
  }
  return planned;
}

/**
 * P4-D9: W pytest runs at once of the fastest baseline file's passing tests, on the unmutated
 * code, with the argv and env of a mutant run; their median wall time less those tests' baseline
 * durations is the startup.
 */
function startupPy(
  run: Run,
  ctx: PyContext,
  base: PyBaseline,
  any: Planned,
): Promise<number | null> {
  const nodeFileOf = (id: string) => id.slice(0, Math.max(0, id.indexOf("::")));
  const durations = new Map(
    [...nodeDurations(base.results)].filter(([id]) => ctx.baselinePassed.has(id)),
  );
  const fastest = fastestFile(durations, nodeFileOf);
  if (fastest === null) {
    return Promise.resolve(null);
  }
  const tests = [...durations.keys()].filter((id) => nodeFileOf(id) === fastest.file).sort();
  const probe: Planned = {
    mutant: any.mutant,
    selection: { tests, coveringTests: tests },
    timeoutMs: any.timeoutMs,
  };
  const file = any.mutant.file;
  const original = ctx.originals.get(file) as Buffer;
  return concurrentStartup(run, base.wallMs, fastest.ms, async (worker, timeoutMs) => {
    const a = await pytestAttempt(run, ctx, worker, file, original, probe, timeoutMs);
    return a.observation.aborted ? null : a.observation.durationMs;
  });
}

/**
 * The canary reserve plans with measured times, not the worst-case T (one slow baseline sample
 * inflates T): startup as measured (P4-D9) plus the selected tests' baseline durations.
 */
function withForecast(ctx: PyContext, base: PyBaseline, startup: number | null): PyContext {
  const durations = nodeDurations(base.results);
  const startMs = startupMs({
    baselineWallMs: base.wallMs,
    totalFileMs: [...durations.values()].reduce((a, b) => a + b, 0),
    baselineWorkers: 1,
    concurrentStartupMs: startup,
  });
  return {
    ...ctx,
    forecast: (p) =>
      startMs + p.selection.tests.reduce((sum, id) => sum + (durations.get(id) ?? 0), 0),
  };
}

/** `--cmd` on Python (FR-26): no probe and no selection; every mutant runs the command. */
async function runCmdPy(
  run: Run,
  ctx: PyContext,
  out: Map<string, MutantExecution>,
  stats: JobStats,
): Promise<void> {
  const base = await runCmdBaseline(run, ctx.job);
  stats.baselineRuns = Math.max(stats.baselineRuns, base.runs);
  stats.baselineMs += base.wallMs * base.runs;
  noteBaseline(run, base.wallMs, ctx.job.mutants.length);
  const timeoutMs = mutantTimeoutMs({
    baselineWallMs: base.wallMs,
    totalFileMs: 0,
    baselineWorkers: 1,
    selectedFileMs: 0,
    factor: run.input.settings.timeoutFactor,
    minTimeoutSec: run.input.settings.minTimeoutSec,
  });
  const planFor = (records: readonly MutantRecord[]) =>
    records.map((mutant) => ({ mutant, selection: { tests: [], coveringTests: [] }, timeoutMs }));
  const planned = planFor(ctx.job.mutants);
  await runMutantsPy(run, ctx, planned, out, stats);
  await escalatePy(run, ctx, out, stats, planFor);
}

/**
 * Review m-F1: a test that imports the code under test by a computed name (`importlib`,
 * `__import__`) is not a static candidate, so its mutants look unreached. Say so, and name the
 * escape hatch, instead of leaving an honest test to read as weak.
 */
function warnComputedImports(
  run: Run,
  job: PyJob,
  pyFiles: readonly string[],
  out: ReadonlyMap<string, MutantExecution>,
): void {
  if (run.input.settings.selection === "all") {
    return;
  }
  const unreached = job.mutants.some((m) => out.get(m.id)?.status === "uncovered");
  if (!unreached) {
    return;
  }
  const s0 = run.space.sandboxes[0] as Sandbox;
  const dynamic = pyFiles.filter(isTestFile).filter((t) => {
    const text = run.deps.fs.readFile(`${pkgDir(s0, job.pkg)}/${t}`)?.toString("utf8") ?? "";
    return /\bimportlib\b|\b__import__\s*\(/.test(text);
  });
  if (dynamic.length > 0) {
    const named = dynamic.slice(0, 3).join(", ");
    run.warnings.push(
      `some Python mutants are reported unreached, but ${named} import modules by a computed name, which static selection cannot follow; rerun with \`--selection all\` to run every test file of the package`,
    );
  }
}

/** Probe targets: each mutated file's site lines, absolute in s0 (02 §2.6 stage 2). */
function traceOf(job: PyJob, s0: Sandbox): Map<string, number[]> {
  const trace = new Map<string, number[]>();
  // Escalation candidates get probe sites too, so their selection is as precise (PR-3A-12).
  for (const m of [...job.mutants, ...(job.reserve ?? [])]) {
    const site = job.pytest.run.sites.get(siteKey(m.file, m.patch.start, m.patch.end));
    if (site !== undefined) {
      const lines = trace.get(`${s0.dir}/${m.file}`) ?? [];
      for (let line = site.line; line <= site.endLine; line++) {
        lines.push(line);
      }
      trace.set(`${s0.dir}/${m.file}`, lines);
    }
  }
  for (const [file, lines] of trace) {
    trace.set(
      file,
      [...new Set(lines)].sort((a, b) => a - b),
    );
  }
  return trace;
}

/** Baseline, selection, canaries, mutants and confirmations for one pytest package. */
export async function runPytestJob(
  run: Run,
  job: PyJob,
  out: Map<string, MutantExecution>,
  stats: JobStats,
): Promise<void> {
  const { fs } = run.deps;
  const s0 = run.space.sandboxes[0] as Sandbox;
  // TC-ACT-041: the plugin is copied for every worker before this job's first spawn.
  const plugins = run.space.sandboxes.map(() => pluginModuleName(() => run.hex()));
  for (const name of plugins) {
    stagePlugin(fs, job.pytest.run.plugin, run.space.py, name, {
      out: `${run.space.out}/${run.hex()}.json`,
      trace: null,
      select: null,
      loaded: null,
      marker: null,
    });
  }
  const files = byFile([...job.mutants, ...(job.reserve ?? [])]);
  const originals = new Map<string, Buffer>();
  for (const file of files.keys()) {
    // The writer's seeded bytes: after a run the disk holds that run's padded bytes (P4-D16).
    originals.set(
      file,
      s0.writer?.original(file) ?? fs.readFile(`${s0.dir}/${file}`) ?? Buffer.alloc(0),
    );
  }
  if (job.cmd !== null) {
    return runCmdPy(run, { job, plugins, originals, baselinePassed: new Set() }, out, stats);
  }
  const prefix = job.pkg === "" ? "" : `${job.pkg}/`;
  const pyFiles = packagePythonFiles(run.input.seedFiles, job.pkg);
  const targets = [...files.keys()].map((f) => f.slice(prefix.length));
  const candidates =
    run.input.settings.selection === "all"
      ? new Map(targets.map((t) => [t, pyFiles.filter(isTestFile)]))
      : staticCandidates(job.pytest.run.helper, fs, {
          root: pkgDir(s0, job.pkg),
          files: pyFiles,
          targets,
        });
  const tests = [...new Set([...candidates.values()].flat())].sort();
  if (tests.length === 0) {
    for (const m of job.mutants) {
      out.set(m.id, uncovered("no-related-tests"));
    }
    warnComputedImports(run, job, pyFiles, out);
    return;
  }
  const trace = traceOf(job, s0);
  const base = await pyBaseline(run, job, plugins[0] as string, tests, trace);
  stats.baselineRuns = Math.max(stats.baselineRuns, base.runs);
  stats.tests += base.results.tests.length;
  stats.interference.push(...base.interference);
  stats.baselineMs += base.wallMs;
  const baselinePassed = new Set(
    base.results.tests.filter((t) => t.outcome === "passed").map((t) => t.id),
  );
  const first = planPy(run, job, job.mutants, candidates, base, out);
  noteBaseline(run, base.wallMs, first.length);
  warnComputedImports(run, job, pyFiles, out);
  if (first.length === 0) {
    return;
  }
  const ctx: PyContext = { job, plugins, originals, baselinePassed };
  // P4-D9: the timeouts use startup as measured with every worker starting at once.
  const startup = await startupPy(run, ctx, base, first[0] as Planned);
  const planned =
    startup === null ? first : planPy(run, job, job.mutants, candidates, base, out, startup);
  const measured = withForecast(ctx, base, startup);
  await runMutantsPy(run, measured, planned, out, stats);
  await escalatePy(run, measured, out, stats, (records, into) =>
    planPy(run, job, records, candidates, base, into, startup),
  );
}

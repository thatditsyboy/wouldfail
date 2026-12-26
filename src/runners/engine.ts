/**
 * Execution (02 §2.5-§2.8, R-PM1, R-PM2, R-PM6, R-PM7, M-08, M-09, premortem M1-M8):
 *
 *   sweep stale roots → reaper → sandboxes (s0 first, the rest during the baseline) → fused
 *   instrumented baseline and one pristine run → judge → select → canaries first → mutants on W
 *   workers under one global deadline → confirmation of suspicious kills → repair after every
 *   run → integrity guard → cleanup.
 *
 * Any cannot-measure condition ends as an `ExecutionError` (never a score); the caller turns it
 * into the verdict and the exit code. Status decisions come from the injected classifier.
 */

import { randomBytes } from "node:crypto";
import { advisoryOf, WouldfailError } from "../core/errors.ts";
import type { RunProgress } from "../core/progress.ts";
import type {
  ExecutionError,
  ExecutionSummary,
  MutantExecution,
  RunnerInfo,
} from "../core/run-types.ts";
import { TOUCH_USER_TREE } from "../core/test-faults.ts";
import { randomEnvName } from "../env/allowlist.ts";
import { resolveConcurrency } from "../exec/limits.ts";
import { nodeChildFlags } from "../exec/node-flags.ts";
import { deadlineController } from "../exec/pool.ts";
import { type Reaper, startReaper } from "../exec/reaper.ts";
import { withFlagClearing } from "../exec/spawn.ts";
import { Supervisor } from "../exec/supervisor.ts";
import { type OwnerRecord, sweepStale } from "../sandbox/cleanup.ts";
import { describeGuardDiff, guardDiff, snapshotGuard } from "../sandbox/guard.ts";
import {
  createRunSpace,
  type RunSpace,
  removeRunSpace,
  type Sandbox,
  trashRunSpace,
  updateOwners,
} from "../sandbox/space.ts";
import { failureFromError, jobsFor, makeRun, runnerCause, seedOne } from "./engine-setup.ts";
import {
  type ExecuteDeps,
  type ExecuteInput,
  ExecutionControl,
  ExecutionStop,
  INTERRUPTED,
  type Job,
  type JobStats,
  stop,
} from "./run-context.ts";
import { runJob } from "./run-mutants.ts";
import { runPytestJob } from "./run-pytest.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { code?: string }).code === "EPERM";
  }
}

interface Collected {
  readonly out: Map<string, MutantExecution>;
  readonly stats: JobStats;
  readonly runners: RunnerInfo[];
  readonly warnings: string[];
  workers: number;
  readonly timing: { seedMs: number; baselineMs: number; mutantsMs: number };
  readonly spawned: { count: number };
}

function summarize(
  input: ExecuteInput,
  deps: ExecuteDeps,
  started: number,
  c: Collected,
  error: ExecutionError | null,
): ExecutionSummary {
  return {
    mutants: error === null ? c.out : new Map(),
    canaries: c.stats.canaries,
    textCanaries: c.stats.textCanaries.kept,
    baseline: {
      runs: c.stats.baselineRuns,
      tests: c.stats.tests,
      interference: [...new Set(c.stats.interference)].sort(),
    },
    runners: c.runners,
    testProcesses: c.spawned.count,
    workers: c.workers,
    concurrency: resolveConcurrency(input.settings.concurrency, {
      cpus: deps.host.cpus,
      freeMemory: Number.POSITIVE_INFINITY,
    }),
    anomalies: [...c.out.values()].filter((m) => m.statusReason === "not-loaded").length,
    incomplete: c.stats.incomplete,
    error,
    warnings: c.warnings,
    ...(c.stats.dropped === undefined || c.stats.dropped.length === 0
      ? {}
      : { droppedWaves: c.stats.dropped }),
    noBail: input.settings.noBail,
    timing: { ...c.timing, totalMs: Math.round(deps.monotonic() - started) },
  };
}

/** Checks done before anything is spawned; a returned error ends the run. */
function precheck(input: ExecuteInput, deps: ExecuteDeps, c: Collected): ExecutionError | Job[] {
  let jobs: Job[];
  try {
    jobs = jobsFor(input, deps);
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      return failureFromError(error, runnerCause(input.changedPaths));
    }
    throw error;
  }
  c.runners.push(
    ...jobs.map((j) => ({
      package: j.pkg,
      runner:
        j.cmd !== null
          ? ("cmd" as const)
          : j.pytest !== undefined
            ? ("pytest" as const)
            : (j.resolved?.runner ?? ("cmd" as const)),
      version:
        j.cmd !== null ? null : (j.pytest?.run.environment.pytest ?? j.resolved?.version ?? null),
    })),
  );
  const free = deps.fs.freeBytes(deps.tmp);
  if (free !== null && free < 1024 ** 3) {
    return {
      code: "WF-E308",
      message: "less than 1 GiB of free disk space for the sandboxes",
      hint: "free disk space under the system temp dir, or set TMPDIR to a larger volume",
      errorClass: "environment",
      details: [],
      finding: null,
    };
  }
  return jobs;
}

/** Runs the jobs inside a live space; integrity guard at the end (WF-E402). */
async function runAll(
  parts: Parameters<typeof makeRun>[0],
  jobs: readonly Job[],
  c: Collected,
): Promise<void> {
  const { input, deps } = parts;
  const guardBefore = snapshotGuard(deps.fs, input.repo, input.gitDir, input.changedPaths);
  const made = makeRun(parts);
  const run = {
    ...made,
    nodeArgs: nodeChildFlags(made.node, deps.nodeBinary, (p) => deps.fs.realpath(p)),
  };
  const seedStart = deps.monotonic();
  seedOne(input, deps, parts.space.sandboxes[0] as Sandbox, parts.hex);
  c.timing.seedMs = Math.round(deps.monotonic() - seedStart);
  if (deps.fault === TOUCH_USER_TREE && input.changedPaths[0] !== undefined) {
    deps.fs.writeFile(`${input.repo}/${input.changedPaths[0]}`, "touched by a test fault\n");
  }
  const runStart = deps.monotonic();
  for (const job of jobs) {
    await (job.pytest === undefined
      ? runJob(run, job, c.out, c.stats)
      : runPytestJob(run, { ...job, pytest: job.pytest }, c.out, c.stats));
  }
  c.timing.baselineMs = c.stats.baselineMs;
  c.timing.mutantsMs = Math.round(deps.monotonic() - runStart - c.stats.baselineMs);
  const changed = guardDiff(
    guardBefore,
    snapshotGuard(deps.fs, input.repo, input.gitDir, input.changedPaths),
  );
  if (changed.length > 0) {
    stop(
      "WF-E402",
      `integrity violation: ${describeGuardDiff(changed)} changed during the run`,
      "report this at the issue URL; wouldfail never writes to your working tree, and in .git only to .git/wouldfail/",
      "internal",
    );
  }
}

function startSupervisor(
  deps: ExecuteDeps,
  reaper: Reaper,
  c: Collected,
  control: ExecutionControl,
): Supervisor | null {
  if (deps.procs === null) {
    return null;
  }
  const supervisor = new Supervisor({
    table: deps.procs,
    freeDisk: () => deps.fs.freeBytes(deps.tmp),
    onDiskLow: () => {
      c.warnings.push("free disk space dropped under 1 GiB during the run");
      control.interrupt();
    },
    onRecord: (pid, start) => reaper.record(pid, start),
  });
  supervisor.start();
  return supervisor;
}

function owner(deps: ExecuteDeps, runId: string, reaper: Reaper): OwnerRecord {
  return {
    magic: "wf1",
    pid: process.pid,
    uid: deps.host.uid,
    startedAt: new Date().toISOString(),
    version: deps.version,
    runId,
    reaper: reaper.pid === null ? null : { pid: reaper.pid, start: "" },
  };
}

/** DX-7: a result map that tells the progress hook each time a mutant gets its first result. */
class SettledMap extends Map<string, MutantExecution> {
  readonly #progress: RunProgress;

  constructor(progress: RunProgress) {
    super();
    this.#progress = progress;
  }

  override set(id: string, value: MutantExecution): this {
    const fresh = !this.has(id);
    super.set(id, value);
    if (fresh) {
      this.#progress.settled(this.size);
    }
    return this;
  }
}

function collected(escalationBudget: number, progress?: RunProgress): Collected {
  return {
    out: progress === undefined ? new Map() : new SettledMap(progress),
    stats: {
      canaries: { count: 0, passed: 0 },
      textCanaries: { kept: 0 },
      baselineRuns: 0,
      tests: 0,
      interference: [],
      baselineMs: 0,
      incomplete: false,
      escalationsLeft: Math.max(0, escalationBudget),
    },
    runners: [],
    warnings: [],
    workers: 0,
    timing: { seedMs: 0, baselineMs: 0, mutantsMs: 0 },
    spawned: { count: 0 },
  };
}

/** The live parts of a run: reaper, marker, sampler, deadline, and the signal hook (R-PM6). */
interface Live {
  readonly reaper: Reaper;
  readonly marker: { readonly name: string };
  readonly record: OwnerRecord;
  readonly supervisor: Supervisor | null;
  readonly deadline: ReturnType<typeof deadlineController>;
  space: RunSpace | null;
  interrupted: boolean;
}

function goLive(
  input: ExecuteInput,
  deps: ExecuteDeps,
  control: ExecutionControl,
  c: Collected,
  random: (size: number) => Buffer,
): Live {
  const hex = () => random(8).toString("hex");
  sweepStale({
    fs: deps.fs,
    tmp: deps.tmp,
    uid: deps.host.uid,
    pidAlive: isAlive,
    sameProcess: isAlive,
  });
  const runId = hex();
  const reaper = startReaper(deps.spawn, deps.nodeBinary, runId, deps.tmp);
  const marker = { name: randomEnvName(random) };
  reaper.marker(marker.name);
  const live: Live = {
    reaper,
    marker,
    record: owner(deps, runId, reaper),
    supervisor: startSupervisor(deps, reaper, c, control),
    deadline: deadlineController(input.deadline - deps.monotonic(), control.signal),
    space: null,
    interrupted: false,
  };
  control.onInterrupt(() => {
    live.interrupted = true;
    for (const trash of live.space === null ? [] : trashRunSpace(deps.fs, live.space, hex)) {
      reaper.root(trash);
    }
    reaper.abandon();
  });
  return live;
}

/** Normal cleanup: kill leftovers, delete the roots, release the reaper with nothing to do. */
async function wrapUp(input: ExecuteInput, deps: ExecuteDeps, live: Live): Promise<void> {
  live.deadline.dispose();
  live.supervisor?.stop();
  if (live.interrupted) {
    return;
  }
  const reaperPid = new Set(live.reaper.pid === null ? [] : [live.reaper.pid]);
  const marker = { name: live.marker.name, value: null };
  await live.supervisor?.sweep(live.supervisor.recorded(), marker, reaperPid);
  if (live.space !== null && !input.settings.keepSandbox) {
    // Flags a test set are cleared on the way; what still stays is named, never left silently.
    const left = removeRunSpace(deps.fs, live.space);
    if (left.length > 0) {
      deps.logger.advisory(advisoryOf("WF-W219", `left behind: ${left.join(", ")}`));
    }
  }
  live.reaper.release();
}

function errorOf(input: ExecuteInput, error: unknown): ExecutionError {
  if (error instanceof ExecutionStop) {
    return error.failure;
  }
  if (error instanceof WouldfailError) {
    return failureFromError(error, runnerCause(input.changedPaths));
  }
  throw error;
}

/** Runs the dispatched mutants. Never throws for a cannot-measure condition: see `error`. */
export async function execute(
  input: ExecuteInput,
  given: ExecuteDeps,
  control: ExecutionControl = new ExecutionControl(),
): Promise<ExecutionSummary> {
  // Every delete in the run space may clear the file flags a test set (state-reset follow-up).
  const deps: ExecuteDeps = { ...given, fs: withFlagClearing(given.fs) };
  const started = deps.monotonic();
  const random = deps.random ?? randomBytes;
  const hex = () => random(8).toString("hex");
  const c = collected(input.escalation?.budget ?? 0, deps.progress);
  const done = (error: ExecutionError | null) => summarize(input, deps, started, c, error);
  if (input.dispatch.length === 0) {
    return done(null);
  }
  const jobs = precheck(input, deps, c);
  if (!Array.isArray(jobs)) {
    return done(jobs);
  }
  const live = goLive(input, deps, control, c, random);
  if (input.python?.root !== undefined) {
    // R-PM6: a signal or a kill must not leave the Python front end's root behind either.
    live.reaper.root(input.python.root);
  }
  const limit = resolveConcurrency(input.settings.concurrency, deps.host);
  const workers = Math.max(1, Math.min(limit, Math.max(2, input.dispatch.length)));
  c.workers = workers;
  if (deps.progress !== undefined) {
    const dispatched = new Set(input.dispatch);
    const lines = new Set(
      input.mutants.filter((m) => dispatched.has(m.id)).map((m) => `${m.file}\u0000${m.line}`),
    );
    deps.progress.start({ mutants: dispatched.size, lines: lines.size, workers });
  }
  try {
    const onRoot = (root: string) => live.reaper.root(root);
    const spaceDeps = { fs: deps.fs, tmp: deps.tmp, owner: live.record, random: hex, onRoot };
    live.space = createRunSpace(spaceDeps, workers);
    updateOwners(deps.fs, live.space, live.record);
    const { supervisor, marker, deadline, space } = { ...live, space: live.space };
    const parts = { input, deps, control, random, hex, space, supervisor, marker, deadline };
    await runAll({ ...parts, warnings: c.warnings, spawned: c.spawned }, jobs, c);
    return done(null);
  } catch (error: unknown) {
    return done(live.interrupted || control.signal.aborted ? INTERRUPTED : errorOf(input, error));
  } finally {
    await wrapUp(input, deps, live);
  }
}

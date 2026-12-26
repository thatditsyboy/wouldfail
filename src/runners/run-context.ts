/**
 * Shared state and helpers of one execution (02 §2.5-§2.8): the inputs, the run context every
 * step reads, the signal control (R-PM6), and how a stop for a cannot-measure condition travels.
 */
import { relative } from "node:path";
import type { Logger } from "../core/log.ts";
import type { MutantRecord } from "../core/mutant-types.ts";
import type { SpawnPort, TreeFs } from "../core/ports.ts";
import type { RunProgress } from "../core/progress.ts";
import type {
  Classifier,
  ExecutionError,
  ParsedResults,
  RunObservation,
} from "../core/run-types.ts";
import type { Redactor } from "../env/redact.ts";
import type { ProcTable } from "../exec/procs.ts";
import type { Supervisor } from "../exec/supervisor.ts";
import { type BeforeRunOptions, beforeRun, type RunSpace, type Sandbox } from "../sandbox/space.ts";
import type { ResolvedRunner } from "./detect.ts";
import type { PytestJob, PythonRun } from "./py-run.ts";
import { type RunOneResult, runOne } from "./run-one.ts";

export const TAIL_BYTES = 1024 * 1024;

export interface ExecuteSettings {
  readonly runner: "auto" | "vitest" | "jest" | "pytest";
  readonly cmd: string | null;
  readonly concurrency: number | "auto";
  readonly timeoutFactor: number;
  readonly minTimeoutSec: number;
  readonly passEnv: readonly string[];
  readonly isolateHome: boolean;
  readonly strictBaseline: boolean;
  readonly noBail: boolean;
  readonly keepSandbox: boolean;
  /** `selection: "all"` (02 §2.6, the escape hatch for dynamic imports); used by pytest jobs. */
  readonly selection?: "related" | "all";
}

export interface ExecuteInput {
  /** Realpath of the repo root. */
  readonly repo: string;
  readonly gitDir: string;
  readonly context: "cli" | "hook" | "action";
  /** `git ls-files --cached --others --exclude-standard` (repo-relative). */
  readonly seedFiles: readonly string[];
  /** Upper bound of paths the change adds (for the seed-cap cause, R-PM4). */
  readonly addedCount: number;
  /** Every changed path (guard set and R-PM4 causes). */
  readonly changedPaths: readonly string[];
  /** Paths the change adds (P7-21: the seed-cap finding names where they are). */
  readonly addedPaths?: readonly string[];
  /** Every reported mutant; `dispatch` lists the ones to run, in order. */
  readonly mutants: readonly MutantRecord[];
  readonly dispatch: readonly string[];
  /**
   * PR-3A-12: the next valid candidate of each line that got a mutant, in priority order, and
   * how many may run (`maxMutants` minus the dispatched count).
   */
  readonly escalation?: { readonly reserve: readonly MutantRecord[]; readonly budget: number };
  readonly settings: ExecuteSettings;
  /** `sandbox.git: true`: makes the copy a fresh one-commit repo with hardened git (SEC-22, m6). */
  readonly gitInit?: (dir: string) => void;
  /** Writes the head commit's tracked content into a sandbox copy (02 §2.2.1). */
  readonly materialize?: (dir: string) => {
    readonly written: readonly string[];
    readonly deleted: readonly string[];
  };
  /** Monotonic ms at which the global deadline passes (FR-24). */
  readonly deadline: number;
  /** Python inputs when Python mutants are dispatched (core/python.ts). */
  readonly python?: PythonRun;
}

export interface ExecuteDeps {
  readonly fs: TreeFs;
  readonly spawn: SpawnPort;
  readonly procs: ProcTable | null;
  readonly classifier: Classifier;
  readonly logger: Logger;
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  /** Realpath of the system temp dir. */
  readonly tmp: string;
  readonly nodeBinary: string;
  readonly host: { readonly cpus: number; readonly freeMemory: number; readonly uid: number };
  readonly version: string;
  readonly monotonic: () => number;
  readonly random?: (size: number) => Buffer;
  /** Fault injection for tests only (TC-EXE-044). */
  readonly fault?: "touch-user-tree" | "mid-mutant" | null;
  /** DX-7: the pre-run estimate and live counter; absent in the hook and the Action. */
  readonly progress?: RunProgress;
}

/** Lets the CLI stop a run on a signal (R-PM6). */
export class ExecutionControl {
  readonly #live = new Set<() => void>();
  readonly #abort = new AbortController();
  #interrupt: (() => void) | null = null;

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  /** Registers a live child's SIGKILL; returns the unregister function. */
  track(kill: () => void): () => void {
    this.#live.add(kill);
    return () => this.#live.delete(kill);
  }

  onInterrupt(handler: () => void): void {
    this.#interrupt = handler;
  }

  /**
   * SIGINT / SIGTERM / SIGHUP: every live child gets SIGKILL at once, the pool stops, the run
   * roots are renamed to trash names and handed to the reaper. Synchronous on purpose: the
   * caller exits right after.
   */
  interrupt(): void {
    for (const kill of this.#live) {
      kill();
    }
    this.#abort.abort(new Error("interrupted"));
    this.#interrupt?.();
  }
}

/** Carries a cannot-measure condition up to `execute`, which reports it. */
export class ExecutionStop extends Error {
  readonly failure: ExecutionError;
  constructor(failure: ExecutionError) {
    super(failure.message);
    this.failure = failure;
  }
}

export function stop(
  code: string,
  message: string,
  hint: string,
  errorClass: ExecutionError["errorClass"],
  details: readonly string[] = [],
  finding: ExecutionError["finding"] = null,
): never {
  throw new ExecutionStop({ code, message, hint, errorClass, details, finding });
}

/** The run was interrupted by a signal: the caller exits with 129/130/143, no report. */
export const INTERRUPTED: ExecutionError = {
  code: "interrupted",
  message: "interrupted",
  hint: "",
  errorClass: "internal",
  details: [],
  finding: null,
};

export interface JobStats {
  readonly canaries: { count: number; passed: number };
  /** Text canaries whose results were kept (PE-53, WF-W220); a dropped wave adds none. */
  readonly textCanaries: { kept: number };
  baselineRuns: number;
  tests: number;
  readonly interference: string[];
  baselineMs: number;
  incomplete: boolean;
  /** Escalations still allowed under `maxMutants` (PR-3A-12), shared by every job. */
  escalationsLeft: number;
  /** Escalation waves planned and dropped, for the WF-W210 wording (P4-D15 unknowns). */
  dropped?: readonly DroppedWave[];
  /** Why the last escalation wave was dropped (see DropWhy). */
  dropWhy?: DropWhy;
}

/**
 * Why an escalation wave was dropped: out of time, a canary that did not finish, or (Python)
 * no line of the wave could take a canary, a fact about the change (coordinator ruling).
 */
export type DropWhy = "time" | "canary" | "no-site";

/** An escalation wave the run planned and dropped (its mutants are P4-D15 unknowns). */
export interface DroppedWave {
  readonly breaks: number;
  readonly lines: number;
  readonly why: DropWhy;
}

export interface Job {
  readonly pkg: string;
  /** The JS runner; null in `cmd` mode. */
  readonly resolved: ResolvedRunner | null;
  /** FR-26 `--cmd`: run through `/bin/sh -c` in the sandbox root; null for a runner. */
  readonly cmd: string | null;
  readonly mutants: readonly MutantRecord[];
  /** Escalation candidates of this package, in priority order (PR-3A-12). */
  readonly reserve?: readonly MutantRecord[];
  /** Set for a Python package: pytest (or `--cmd`) under the detected interpreter. */
  readonly pytest?: PytestJob;
}

export interface Run {
  readonly input: ExecuteInput;
  readonly deps: ExecuteDeps;
  readonly control: ExecutionControl;
  readonly random: (size: number) => Buffer;
  readonly hex: () => string;
  readonly space: RunSpace;
  readonly supervisor: Supervisor | null;
  readonly marker: { readonly name: string };
  readonly env: { readonly hits: string; readonly load: string };
  readonly probeGlobal: string;
  readonly redact: Redactor;
  readonly childEnv: (sandbox: Sandbox, extra: Record<string, string>) => Record<string, string>;
  readonly node: string;
  /** `--disable-sigusr1` when `node` is wouldfail's own Node, else nothing (P8-W7, P8-25). */
  readonly nodeArgs: readonly string[];
  readonly sequencer: string;
  readonly deadline: { readonly signal: AbortSignal; readonly expired: () => boolean };
  readonly warnings: string[];
  readonly dropped: readonly string[];
  /** Seeds every sandbox but s0, once (the first baseline overlaps it). */
  readonly seedRest: () => void;
  /** The runner's own parallelism during the baseline. */
  readonly baselineWorkers: number;
  /** Test processes started so far, counted where they are spawned (WF-W212 needs one). */
  readonly spawned: { count: number };
  /** Packages whose baseline failed for obsolete snapshots alone. */
  readonly obsoleteSnapshots: Set<string>;
}

export function relativeTests(pkg: string, tests: readonly string[]): string[] {
  return tests.map((t) => (pkg !== "" && t.startsWith(`${pkg}/`) ? t.slice(pkg.length + 1) : t));
}

/**
 * A proof file in the sandbox's own root under a random name, and the path a child sees: relative
 * to its cwd, so no environment variable names the control root (review M4).
 */
export function proofPath(run: Run, sandbox: Sandbox, job: Job, ext: string) {
  const abs = `${sandbox.root}/.${run.hex()}${ext}`;
  const cwd = job.pkg === "" ? sandbox.dir : `${sandbox.dir}/${job.pkg}`;
  return { abs, rel: relative(cwd, abs) };
}

/**
 * WF-E330: the reset could not remove what a test left (a file flag only root can clear, a
 * root-owned file), or found something right after the wipe. The run never goes on on top of it.
 * Paths are named relative to the sandbox root (`w/` the working copy, `t/` TMPDIR, `h/` HOME,
 * `c/` the runner cache).
 */
function refusedReset(sandbox: Sandbox, paths: readonly string[]): never {
  const shown = paths.slice(0, 5).map((p) => relative(sandbox.root, p));
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : "";
  return stop(
    "WF-E330",
    `a test left files in its sandbox that wouldfail could not remove before the next run (${shown.join(", ")}${more}); nothing was measured`,
    "remove whatever in the tests sets file flags (`chflags`, `chattr +i`) or root ownership on files it creates",
    "repo",
    paths.map((p) => relative(sandbox.root, p)),
  );
}

/** Spawns the runner for `job` in `sandbox` with the run's env and marker. */
export function spawnRunner(
  run: Run,
  sandbox: Sandbox,
  job: Job,
  args: readonly string[],
  extraEnv: Record<string, string>,
  timeoutMs: number,
  options: BeforeRunOptions = {},
): Promise<RunOneResult> {
  // R27: the run marker's name is random per run, its value per spawn, so a sweep can target one
  // tree (this spawn) or every tree of the run (cleanup and the reaper).
  const marker = { name: run.marker.name, value: run.hex() };
  // The one reset step: nothing a test wrote survives, and every mutable file is fresh (PE-23,
  // PE-31, P4-D16).
  const reset = beforeRun(run.deps.fs, run.input.repo, sandbox, options);
  if (reset.refused.length > 0) {
    refusedReset(sandbox, reset.refused);
  }
  run.spawned.count += 1;
  return runOne(
    {
      file: job.cmd !== null ? "/bin/sh" : (job.pytest?.python ?? run.node),
      args: job.cmd !== null ? ["-c", job.cmd] : job.pytest ? args : [...run.nodeArgs, ...args],
      cwd: job.pkg === "" ? sandbox.dir : `${sandbox.dir}/${job.pkg}`,
      env: run.childEnv(sandbox, { ...extraEnv, [marker.name]: marker.value }),
      timeoutMs,
      signal: run.deadline.signal,
      marker,
      tailBytes: TAIL_BYTES,
    },
    {
      spawn: run.deps.spawn,
      supervisor: run.supervisor,
      onStart: (kill) => run.control.track(kill),
    },
  );
}

export function observation(
  run: Run,
  result: RunOneResult,
  read: { results: ParsedResults | null; problem: RunObservation["resultsProblem"] },
  loaded: boolean | null,
): RunObservation {
  const o = result.outcome;
  return {
    status: o.status,
    signal: o.signal,
    spawnError: o.spawnError,
    timedOut: result.timedOut,
    resourceLimit: result.resourceLimit,
    aborted: result.aborted,
    results: read.results,
    resultsProblem: read.problem,
    loaded,
    durationMs: o.durationMs,
    output: run.redact(`${o.stdoutTail.toString("utf8")}\n${o.stderrTail.toString("utf8")}`),
    contention: o.contention,
  };
}

/** Absolute test paths from a runner are made repo-relative against the sandbox copy. */
export function resultRoots(sandbox: Sandbox): string[] {
  return [sandbox.dir];
}

/** DX-7: a package's baseline is done; `mutants` of its mutants will now run. */
export function noteBaseline(run: Run, wallMs: number, mutants: number): void {
  run.deps.progress?.baseline({ wallMs, mutants });
}

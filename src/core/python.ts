/**
 * The Python half of a run (02 §2.9.3, ADR-04), opened before generation when a changed `.py`
 * source is in scope: interpreter detection (8 steps, WF-E323 for an interpreter the change
 * supplies), the `-I` environment probe and floors (WF-E304/E305), the shipped helper and pytest
 * plugin read into memory once and copied to a run-private directory before the first spawn
 * (TC-ACT-041), and the front end the planner uses. Shares core/pipeline.ts's import rights.
 */
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomEnvName } from "../env/allowlist.ts";
import { type Reaper, startReaper } from "../exec/reaper.ts";
import { asyncProcPort, nodeSpawnPort } from "../exec/spawn.ts";
import { createGit } from "../git/exec.ts";
import { seedList } from "../git/seed.ts";
import { classifyAnalysisFailure } from "../lang/py/analysis.ts";
import { PythonGenerator } from "../lang/py/generate.ts";
import { findPythonAsset, HELPER_FILE, PLUGIN_FILE, PythonHelper } from "../lang/py/helper.ts";
import {
  detectInterpreter,
  displayPython,
  type Interpreter,
  interpreterFinding,
  type PythonEnvironment,
  probeEnvironment,
  reportedPython,
} from "../lang/py/interpreter.ts";
import { shadowedTyping } from "../lang/py/local-modules.ts";
import { type PytestSignal, pytestSignals, pythonPackageRoot } from "../lang/py/project.ts";
import type { PythonRun } from "../runners/py-run.ts";
import { createRoot, deleteRoot, sweepStale } from "../sandbox/cleanup.ts";
import type { AnalysisFailureInput } from "../score/causes.ts";
import { WouldfailError } from "./errors.ts";
import type { Logger } from "./log.ts";
import { OPERATOR_PRIORITY } from "./mutant-types.ts";
import type { ChangePlan, DoctorPython, ScopeAnalysis } from "./pipeline.ts";
import type { AsyncProcPort, ProcPort, TreeFs } from "./ports.ts";
import type { ExecutionError, ExecutionSummary } from "./run-types.ts";
import { faultyHelperPort, type HelperFault } from "./test-faults.ts";
import type { Context } from "./types.ts";
import { VERSION } from "./version.ts";

/** The minimal environment of the helper and the probe (`-I` ignores PYTHON* anyway). */
const HELPER_ENV: Readonly<Record<string, string>> = { PATH: "/usr/bin:/bin" };

export interface PythonDeps {
  readonly fs: TreeFs;
  readonly proc: ProcPort;
  /** Starts the planning reaper (default: the real reaper sidecar); tests may stub it. */
  readonly startReaper?: (
    runId: string,
    tmp: string,
  ) => Pick<Reaper, "marker" | "root" | "release">;
  /** Non-blocking port for the helper's per-file calls (default: `child_process.spawn`). */
  readonly asyncProc?: AsyncProcPort;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Realpath of the system temp dir. */
  readonly tmp: string;
  readonly logger: Logger;
  readonly context: Context;
  /** `--python` from the command line (the config value is read from the analysis). */
  readonly flagPython: string | null;
  /**
   * False when nothing runs tests (`--dry-run`, `doctor --mutants`): the interpreter is still
   * detected and must meet the Python floor, but pytest is not required (P4-E5, PLAN §3.6.23).
   */
  readonly requirePytest?: boolean;
  /** Test builds only (§3.6.21): fail the helper on marked files (`test-faults.ts`). */
  readonly helperFault?: HelperFault;
  readonly random?: (size: number) => Buffer;
}

export interface PythonFrontEnd {
  readonly interpreter: Interpreter;
  readonly environment: PythonEnvironment;
  /** How messages name the interpreter (never an absolute path outside the repo). */
  readonly display: string;
  /** `run.python` / `run.pythonVersion` (OQ-06: name and version only). */
  readonly reported: { readonly python: string; readonly pythonVersion: string };
  readonly generator: PythonGenerator;
  readonly helper: PythonHelper;
  /** The helper's copy in the run-private directory. */
  readonly helperPath: string;
  /** The plugin's bytes, read before any spawn (TC-ACT-041). */
  readonly plugin: Buffer;
  /** The run root holding the helper copy and the scratch files. */
  readonly root: string;
  close(): void;
}

function defaultReaper(runId: string, tmp: string): Pick<Reaper, "marker" | "root" | "release"> {
  return startReaper(nodeSpawnPort, process.execPath, runId, tmp);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { code?: string }).code === "EPERM";
  }
}

/**
 * P4-F3: the helper's `mutants` for every changed Python source, ahead of the synchronous
 * planner and without blocking, so SIGINT and SIGTERM stop generation at once (the handler kills
 * the helper child and removes the run root). False when `signal` stopped it.
 */
export async function preparePython(
  analysis: ScopeAnalysis,
  front: PythonFrontEnd,
  signal: AbortSignal,
): Promise<boolean> {
  const values = analysis.config.values;
  const sources = analysis.scope.files.filter((f) => f.role === "source" && f.language === "py");
  const bytes = analysis.source.readHead(sources.map((f) => f.path));
  const files = sources.flatMap((f) => {
    const content = bytes.get(f.path);
    return content === undefined ? [] : [{ path: f.path, bytes: content, changed: f.lines }];
  });
  const options = {
    operators: new Set(OPERATOR_PRIORITY.filter((op) => values.get(`operators.${op}`) !== false)),
    skipCalls: (values.get("skipCalls") as readonly string[] | undefined) ?? [],
  };
  return front.generator.prepare(files, options, signal);
}

/** Whether the scoped change has Python source to mutate. */
export function needsPython(analysis: ScopeAnalysis): boolean {
  return analysis.scope.files.some((f) => f.role === "source" && f.language === "py");
}

function assetDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** Paths git tracks or would add (untracked, not ignored): what a change can supply (P4-W3). */
function writableBy(analysis: ScopeAnalysis, deps: PythonDeps): (rel: string) => boolean {
  let paths: ReadonlySet<string> | null = null;
  return (rel) => {
    if (paths === null) {
      const git = createGit({
        cwd: analysis.repo.root,
        context: deps.context,
        logger: deps.logger,
        parentEnv: deps.env,
      });
      paths = new Set(seedList(git));
    }
    const clean = rel.replace(/\/+$/, "");
    if (paths.has(clean)) {
      return true;
    }
    for (const path of paths) {
      if (path.startsWith(`${clean}/`)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * TC-ACT-041: the helper and the plugin are read now, before any child starts; later reads use
 * the copies. The run root is like the sandboxes' (`tmp-*`, 0700, owner record): removed on
 * close, and swept by a later run if this process dies first.
 */
function stageAssets(deps: PythonDeps): {
  readonly root: string;
  readonly helperPath: string;
  readonly plugin: Buffer;
  readonly helperEnv: Readonly<Record<string, string>>;
  readonly close: () => void;
} {
  const { fs } = deps;
  const random = deps.random ?? randomBytes;
  // P4-F3: a run killed while generating left its root with a dead owner; every Python run,
  // dry runs included, removes such roots first.
  sweepStale({
    fs,
    tmp: deps.tmp,
    uid: process.getuid?.() ?? 0,
    pidAlive: isAlive,
    sameProcess: isAlive,
  });
  const helperSource = fs.readFile(findPythonAsset(fs, assetDir(), HELPER_FILE));
  const plugin = fs.readFile(findPythonAsset(fs, assetDir(), PLUGIN_FILE));
  if (helperSource === null || plugin === null) {
    throw new WouldfailError("WF-E401", "the bundled Python files could not be read");
  }
  const root = createRoot(fs, deps.tmp, {
    magic: "wf1",
    pid: process.pid,
    uid: process.getuid?.() ?? 0,
    startedAt: new Date().toISOString(),
    version: VERSION,
    runId: random(8).toString("hex"),
    reaper: null,
  });
  fs.mkdirp(`${root}/work`);
  const helperPath = `${root}/${random(6).toString("hex")}.py`;
  fs.writeFile(helperPath, helperSource);
  // FD-2, m-D1 (R-PM6): a reaper holds the root from now on, and every helper child carries its
  // marker. If wouldfail dies in a window where no handler can run (a kill, or a signal during
  // the planner's synchronous compile checks, which take the default action), the reaper kills
  // the helper and deletes the root.
  const runId = random(8).toString("hex");
  const marker = randomEnvName(random);
  const reaper = (deps.startReaper ?? defaultReaper)(runId, deps.tmp);
  reaper.marker(marker);
  reaper.root(root);
  return {
    root,
    helperPath,
    plugin,
    helperEnv: { ...HELPER_ENV, [marker]: runId },
    close: () => {
      deleteRoot(fs, root, deps.tmp);
      reaper.release();
    },
  };
}

/** The package root of the first changed Python source, repo-relative (`""`: the root). */
function packageRelOf(analysis: ScopeAnalysis, fs: TreeFs): string {
  const repoRoot = analysis.repo.root;
  const first = analysis.scope.files.find((f) => f.role === "source" && f.language === "py");
  const exists = (rel: string) => fs.lstat(rel === "" ? repoRoot : `${repoRoot}/${rel}`) !== null;
  return first === undefined ? "" : pythonPackageRoot(first.path, exists);
}

/** Why doctor says pytest (FR-07, TC-SCP-022): the strongest signal, in doctor's words. */
const SIGNAL_TEXT: Readonly<Record<Exclude<PytestSignal, "importable">, (root: string) => string>> =
  {
    "ini-options": (root) => `configured in ${root === "" ? "" : `${root}/`}pyproject.toml`,
    "pytest-ini": (root) => `configured in ${root === "" ? "" : `${root}/`}pytest.ini`,
    conftest: (root) => `${root === "" ? "" : `${root}/`}conftest.py found`,
    deps: () => "pytest listed in the project's dependencies",
  };

/**
 * `wf doctor`'s pytest line (TC-SCP-022, -026, -048): the run's own detection and probe
 * (`resolvePython`), so doctor names the interpreter a run would pick, or the error a run would
 * stop on (a WF-E323 refusal is decided before anything is executed), and why pytest.
 */
export function doctorPython(
  analysis: ScopeAnalysis,
  deps: PythonDeps,
): { python: DoctorPython | null; error: WouldfailError | null; signal: string } {
  const { fs } = deps;
  const rel = packageRelOf(analysis, fs);
  const abs = rel === "" ? analysis.repo.root : `${analysis.repo.root}/${rel}`;
  const read = (path: string) => fs.readFile(`${analysis.repo.root}/${path}`);
  const listed = fs.readdir(abs).map((name) => (rel === "" ? name : `${rel}/${name}`));
  const found = pytestSignals(rel, read, listed, false)[0];
  const signal =
    found === undefined || found === "importable"
      ? "assumed; no pytest configuration found"
      : SIGNAL_TEXT[found](rel);
  try {
    const resolved = resolvePython(analysis, deps, deps.tmp);
    return {
      python: {
        display: resolved.display,
        version: resolved.environment.version.join("."),
        pytest: resolved.environment.pytest,
        source: resolved.interpreter.source,
      },
      error: null,
      signal,
    };
  } catch (error: unknown) {
    if (!(error instanceof WouldfailError)) {
      throw error;
    }
    return { python: null, error, signal };
  }
}

/** The interpreter a run would use, how messages name it, and what its probe found. */
export interface ResolvedPython {
  readonly interpreter: Interpreter;
  readonly environment: PythonEnvironment;
  readonly display: string;
}

/**
 * Detection, then the `-I` probe: the one path `wf` and `wf doctor` share (TC-SCP-022, -026,
 * -048). The refusal of an interpreter the change supplies (WF-E323) is decided by
 * `detectInterpreter` from git and the file system alone, before anything is executed, so a
 * planted interpreter never runs, not even for the version probe. `workDir` is the probe's cwd,
 * outside the repository.
 */
export function resolvePython(
  analysis: ScopeAnalysis,
  deps: PythonDeps,
  workDir: string,
): ResolvedPython {
  const { fs } = deps;
  const repoRoot = analysis.repo.root;
  const packageRel = packageRelOf(analysis, fs);
  // Absolute, as `detectInterpreter` requires: the repository root for a root package.
  const packageRoot = packageRel === "" ? repoRoot : `${repoRoot}/${packageRel}`;
  const configured = analysis.config.values.get("python");
  const explicit =
    deps.flagPython !== null
      ? { path: deps.flagPython, from: "flag" as const }
      : typeof configured === "string"
        ? { path: configured, from: "config" as const }
        : null;
  const interpreter = detectInterpreter(
    { repoRoot, packageRoot, explicit, env: deps.env, platform: process.platform },
    { fs, proc: deps.proc, tmpDir: workDir, agentWritable: writableBy(analysis, deps) },
  );
  const display = displayPython(interpreter.path, {
    repoRoot,
    home: deps.env["HOME"] ?? null,
  });
  deps.logger.event("phase.done", {
    phase: "python-interpreter",
    python: interpreter.path,
    source: interpreter.source,
  });
  const environment = probeEnvironment(interpreter.path, {
    proc: deps.proc,
    tmpDir: workDir,
    env: HELPER_ENV,
    display,
    pytest: deps.requirePytest ?? true,
  });
  return { interpreter, environment, display };
}

/** A changed file's bytes at the base ref, under its old name if it moved; null when it is new. */
function baseVersion(analysis: ScopeAnalysis, path: string): Buffer | null {
  const file = analysis.diff.find((f) => f.path === path);
  if (file === undefined || file.status === "added") {
    return null;
  }
  const from = file.oldPath ?? path;
  return analysis.source.readBase([from]).get(from) ?? null;
}

/**
 * Detects and probes the interpreter, stages the shipped Python files and builds the front end.
 * Throws WF-E323 (with a T08 finding), WF-E304 or WF-E305 when Python cannot be used.
 */
export function openPython(analysis: ScopeAnalysis, deps: PythonDeps): PythonFrontEnd {
  const { fs } = deps;
  const { root, helperPath, plugin, helperEnv, close } = stageAssets(deps);
  try {
    const { interpreter, environment, display } = resolvePython(analysis, deps, `${root}/work`);
    const helper = new PythonHelper({
      proc:
        deps.helperFault === undefined
          ? deps.proc
          : faultyHelperPort(deps.proc, fs, deps.helperFault),
      // P4-F3: the long per-file calls run without blocking, so a signal is handled at once.
      // A test-build fault keeps the blocking port it wraps.
      ...(deps.helperFault === undefined ? { asyncProc: deps.asyncProc ?? asyncProcPort } : {}),
      environment,
      helperPath,
      cwd: `${root}/work`,
      env: helperEnv,
      display,
      onSpawn: (argv, cwd) =>
        deps.logger.event("phase.done", { phase: "python-helper", argv: argv.join(" "), cwd }),
    });
    const generator = new PythonGenerator({
      helper,
      fs,
      base: (path) => baseVersion(analysis, path),
      localTyping: () => shadowedTyping(analysis.source.listHead()),
      scratch: `${root}/work`,
    });
    return {
      interpreter,
      environment,
      display,
      reported: reportedPython(interpreter, environment),
      generator,
      helper,
      helperPath,
      plugin,
      root,
      close,
    };
  } catch (error: unknown) {
    close();
    throw error;
  }
}

/** A Python front-end refusal as the run's single cause (WF-E323 keeps its T08 finding). */
export function pythonFailure(error: WouldfailError, changed: readonly string[]): ExecutionError {
  const finding = interpreterFinding(error);
  const pythonInput = changed.find((p) =>
    /(^|\/)(\.python-version|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(\.lock)?|setup\.cfg)$/.test(
      p,
    ),
  );
  const caused = pythonInput !== undefined && ["WF-E304", "WF-E305"].includes(error.code);
  const errorClass =
    error.code === "WF-E323" || caused
      ? "repo"
      : error.errorClass === "internal"
        ? "internal"
        : "environment";
  const file = finding?.file ?? (caused ? (pythonInput as string) : null);
  return {
    code: error.code,
    message: error.message,
    hint: error.hint ?? "",
    errorClass,
    details: [],
    finding:
      file === null
        ? null
        : {
            rule: "T08",
            subRule: "unmeasurable",
            severity: "error",
            file,
            message:
              finding?.message ??
              `this change to ${file} left the Python environment unusable, so the change cannot be measured`,
          },
  };
}

/** An execution summary that carries only a cause: nothing was generated or run. */
export function failedSummary(error: ExecutionError): ExecutionSummary {
  return {
    mutants: new Map(),
    canaries: { count: 0, passed: 0 },
    baseline: { runs: 0, tests: 0, interference: [] },
    runners: [],
    testProcesses: 0,
    workers: 0,
    concurrency: 1,
    anomalies: 0,
    incomplete: false,
    error,
    warnings: [],
    noBail: false,
    timing: { seedMs: 0, baselineMs: 0, mutantsMs: 0, totalMs: 0 },
  };
}

/**
 * WF-E322 for Python files the helper could not analyse at head (P4-W1, P4-W4): class `repo`
 * when the change introduced the trigger (the base analysed, or the file is new) or the file
 * does not parse, otherwise `internal`; a T08 error when the file was source at base.
 */
export function pythonAnalysisFailures(
  analysis: ScopeAnalysis,
  change: ChangePlan,
  front: PythonFrontEnd,
): AnalysisFailureInput[] {
  const failed = change.parseErrors.filter((e) => front.generator.failures.has(e.path));
  const base = analysis.source.readBase(failed.map((e) => e.path));
  return failed.map((failure) => {
    const bytes = base.get(failure.path);
    const verdict = classifyAnalysisFailure({
      path: failure.path,
      head: front.generator.failures.get(failure.path) ?? "parse-error",
      base: bytes === undefined ? "absent" : front.generator.analyse(failure.path, bytes),
      sourceAtBase: bytes !== undefined,
    });
    return {
      path: failure.path,
      message: failure.message,
      errorClass: verdict.errorClass,
      finding: verdict.finding,
    };
  });
}

/** What the engine needs from the front end to run Python mutants. */
export function pythonRun(front: PythonFrontEnd): PythonRun {
  return {
    environment: front.environment,
    plugin: front.plugin,
    sites: front.generator.sites,
    anchors: front.generator.anchors,
    helper: front.helper,
    root: front.root,
  };
}

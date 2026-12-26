/**
 * One check, from a scoped change to report v1 (02 §2.1-§2.12): tamper, generation, execution,
 * score and verdict. `wouldfail run` and the Action's analyze step both call it, so the two
 * surfaces cannot drift (ADR-09).
 *
 * - Scope alone cannot measure (WF-E318/E319/E320, OQ-02) or a changed file does not parse
 *   (WF-E322, P3B-2): the report is built with no generation or no execution; nothing runs.
 *   Tamper still runs: it is static and reads only git.
 * - Execution errors travel as report causes with their class by cause (R-PM4): the tamper
 *   engine's runner inputs name the change that caused one, else the executor's own signal.
 * - A signal stops the run through the execution control; the caller exits 129/130/143.
 * The execution half is imported lazily so `--version` and `--help` never load it (Q9).
 */

import { isAbsolute } from "node:path";
import { buildChildEnv } from "../env/allowlist.ts";
import { createRedactor, secretValuesOf } from "../env/redact.ts";
import { nodeBinaryProbe } from "../git/exec.ts";
import {
  firstFactsPort,
  HELPER_FAILED_ON,
  HELPER_NOT_REACHED,
  pathPythons,
} from "../lang/py/facts-port.ts";
import {
  buildReport,
  type CauseInput,
  type ExecutionInput,
  hookBlocks,
  type MutantOutcome,
  type ReportInput,
  reportSettings,
  scopeStops,
} from "../report/index.ts";
import type { PythonFactsPort } from "../tamper/types.ts";
import { classifyByCause } from "../tamper/unmeasurable.ts";
import { backstopFindings } from "./backstop.ts";
import {
  declaredNodeNotice,
  NODE_DECLARATIONS,
  parseVersion as parseNodeVersion,
} from "./declared-node.ts";
import { advisoryOf, ERROR_CATALOGUE, type ErrorCode, WouldfailError } from "./errors.ts";
import type { Logger } from "./log.ts";
import {
  analyzeTamper,
  type ChangePlan,
  loadGenerators,
  planChange,
  type ScopeAnalysis,
  tamperChanges,
} from "./pipeline.ts";
import type { FsPort, ProcPort, SpawnPort, TreeFs } from "./ports.ts";
import type { RunProgress } from "./progress.ts";
import type { PythonDeps, PythonFrontEnd } from "./python.ts";
import type { ReportV1, Verdict } from "./report-types.ts";
import type { ExecutionSummary, MutantExecution } from "./run-types.ts";
import { helperFaultOf, MID_MUTANT, type TestFault, TOUCH_USER_TREE } from "./test-faults.ts";
import { APPLE_LAUNCHER, actionPathRoots, trustedPythons } from "./trusted-bin.ts";
import type { Context, TamperFinding, TamperResult, TamperSkippedFile } from "./types.ts";

export interface CheckOptions {
  readonly context: Context;
  readonly noBail: boolean;
  readonly noStrictBaseline: boolean;
  readonly keepSandbox: boolean;
  readonly isolateHome: boolean | null;
  /**
   * Hard ceiling on the run's budget in seconds (premortem M14): the hook passes its harness
   * timeout minus 15 s so a decision is always written before the harness kills it.
   */
  readonly maxBudgetSec?: number;
  /** `--python` (the config value is read from the analysis). */
  readonly python?: string | null;
  /**
   * P4-D15: the decision the caller really makes from a verdict. The hook passes its block at the
   * `hook.blockOn` it applies, so the comparison tests that exact decision.
   */
  readonly decision?: (verdict: Verdict) => string;
}

export interface CheckDeps {
  readonly fs: TreeFs;
  /** Synchronous port: the Python facts helper only. */
  readonly proc: ProcPort;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Real path of the system temporary directory. */
  readonly tmp: string;
  readonly monotonic: () => number;
  /** `monotonic()` when the run started (the budget counts from here). */
  readonly started: number;
  /** ISO-8601 UTC. */
  readonly startedAt: string;
  readonly spawn?: SpawnPort;
  /** Registers what a signal must do before the process exits (R-PM6). */
  readonly onInterrupt?: (stop: () => void) => void;
  /** Execution warnings (one line each, already worded). */
  readonly warn: (text: string) => void;
  /** Test-only faults (test builds only, §3.6.21): TC-EXE-044, TC-CLN-002, TC-SCP-049 (b)/(c). */
  readonly fault?: TestFault | null;
  /** Interpreters for the tamper engine's Python facts; resolved from the context when absent. */
  readonly pythons?: readonly string[];
  /** DX-7: the pre-run estimate and live counter (the CLI's pretty output only). */
  readonly progress?: RunProgress;
}

export type CheckOutcome =
  | { readonly kind: "report"; readonly report: ReportV1; readonly exitCode: number }
  | { readonly kind: "interrupted" };

interface Stage {
  change: ChangePlan | null;
  /** `run.python` / `run.pythonVersion` (OQ-06), once an interpreter was chosen. */
  python: { readonly python: string; readonly pythonVersion: string } | null;
  summary: ExecutionSummary | null;
  analysisFailures: ReportInput["analysisFailures"];
  readonly phases: {
    scope: number;
    generate: number;
    sandbox: number;
    baseline: number;
    mutants: number;
    report: number;
  };
}

function touchesPython(analysis: ScopeAnalysis): boolean {
  return analysis.diff.some((f) => f.path.endsWith(".py") || f.oldPath?.endsWith(".py") === true);
}

/**
 * Interpreters for the Python facts helper (PR5-9): in Action mode every system `python3` from the
 * trusted directories first (R-PM3, PS-18), then `PATH` minus the workspace, RUNNER_TEMP and HOME
 * except RUNNER_TOOL_CACHE (PS-19); elsewhere `PATH` only. Never one inside the repository, and on
 * darwin never Apple's launcher (PS-20).
 */
export function factsPythons(
  context: Context,
  fs: TreeFs,
  env: Readonly<Record<string, string | undefined>>,
  repoRoot: string,
): string[] {
  if (context !== "action") {
    return pathPythons(fs, env, repoRoot);
  }
  // Compared by real path, so the roots are resolved too (macOS: /var is /private/var). The
  // tool cache lifts only the HOME refusal, never the workspace or RUNNER_TEMP one (PS-22).
  const roots = actionPathRoots(env, (p) => fs.realpath(p));
  const path = pathPythons(fs, env, repoRoot, {
    refuse: roots.always,
    refuseUnlessAllowed: roots.home,
    allow: roots.toolCache,
  });
  return [...new Set([...trustedPythons(env, nodeBinaryProbe), ...path])];
}

function factsPort(
  analysis: ScopeAnalysis,
  context: Context,
  deps: Pick<CheckDeps, "fs" | "proc" | "env" | "tmp" | "pythons">,
  flag: string | null,
): PythonFactsPort | null {
  if (!touchesPython(analysis)) {
    return null;
  }
  const root = analysis.repo.root;
  const last = flagPythonCandidate(flag, context, deps.fs, root).path;
  const pythons = deps.pythons ?? [
    ...factsPythons(context, deps.fs, deps.env, root),
    ...(last === null ? [] : [last]),
  ];
  return firstFactsPort([...new Set(pythons)], { fs: deps.fs, proc: deps.proc, cwd: deps.tmp });
}

/**
 * PS-24: the `--python` flag as the tamper helper's last candidate, in the CLI only (never the
 * hook or the Action, never config, a venv or Poetry). The value comes from the flag itself;
 * relative paths start at the repository root; the resolved path runs, never the link. Refused
 * only inside the repository (the CLI's PATH rule) and when it is Apple's launcher on darwin.
 * `note` says why it could not help, for WF-E326, with no absolute path.
 */
export function flagPythonCandidate(
  flag: string | null,
  context: Context,
  fs: Pick<TreeFs, "realpath" | "lstat">,
  repoRoot: string,
  platform: string = process.platform,
): { readonly path: string | null; readonly note: string | null } {
  if (flag === null || flag === "" || context !== "cli") {
    return { path: null, note: null };
  }
  const given = isAbsolute(flag) ? flag : `${repoRoot.replace(/\/+$/, "")}/${flag}`;
  const real = fs.realpath(given);
  const stat = real === null ? null : fs.lstat(real);
  if (real === null || stat?.kind !== "file" || (stat.mode & 0o111) === 0) {
    return { path: null, note: "the given --python was not found or is not executable" };
  }
  const root = (fs.realpath(repoRoot) ?? repoRoot).replace(/\/+$/, "");
  if (real === root || real.startsWith(`${root}/`)) {
    return {
      path: null,
      note: "the given --python lies inside the repository, so the change could have written it",
    };
  }
  if (platform === "darwin" && real === APPLE_LAUNCHER) {
    return {
      path: null,
      note: "the given --python is Apple's launcher, which wouldfail never runs",
    };
  }
  return { path: real, note: "the given --python is older than 3.10 or does not run" };
}

/** Every system `python3` from the trusted directories, in order (R-PM3, PS-18). */
export function systemPythons(env: Readonly<Record<string, string | undefined>>): string[] {
  return trustedPythons(env, nodeBinaryProbe);
}

/** The Python facts port from the first interpreter that runs and meets the floor, or null. */
export function pythonFactsFor(
  candidates: readonly string[],
  deps: { readonly fs: FsPort; readonly proc: ProcPort; readonly cwd: string },
): PythonFactsPort | null {
  return firstFactsPort(candidates, deps);
}

/**
 * A changed file with the test role that the rules read as code. The role follows the runner's own
 * patterns, so any name a runner collects counts (watchdog, tamper-gap review). Only data under a
 * test folder is left out: non-code files, and files under snapshot or fixture folders unless
 * their name is one a runner collects by default.
 */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py)$/;
const DATA_DIR = /(?:^|\/)(?:__snapshots__|__fixtures__|fixtures?)\//;
/** Runner default test names: under a data folder these still count, since runners collect them. */
const TEST_NAME =
  /(?:^|\/)(?:[^/]*\.(?:test|spec)\.[^/]+|test_[^/]*\.py|[^/]*_test\.py|conftest\.py)$/;
const isTestCode = (path: string) =>
  CODE_FILE.test(path) && (!DATA_DIR.test(path) || TEST_NAME.test(path));

/** Changed tamper inputs the rules could not read (rulings 2026-12-22). */
export interface TamperGaps {
  /** WF-E326: Python test inputs with no usable Python helper (none found, or it failed). */
  readonly python: readonly TamperSkippedFile[];
  /** WF-E327: test files whose head version does not parse, is over the cap or is binary. */
  readonly head: readonly TamperSkippedFile[];
  /** Base version unreadable, head readable: a warning, never a failed gate. */
  readonly base: readonly TamperSkippedFile[];
}

export function tamperGaps(
  analysis: ScopeAnalysis,
  tamper: Pick<TamperResult, "skipped">,
): TamperGaps {
  const tests = tamperChanges(analysis).filter((c) => c.role === "test");
  const headPaths = new Set(tests.map((c) => c.path));
  const basePaths = new Set(tests.map((c) => c.oldPath ?? c.path));
  const py = (path: string) => path.endsWith(".py");
  const python: TamperSkippedFile[] = [];
  const head: TamperSkippedFile[] = [];
  const base: TamperSkippedFile[] = [];
  const headUnread = new Set(
    tamper.skipped.filter((s) => (s.side ?? "head") === "head").map((s) => s.path),
  );
  for (const s of tamper.skipped) {
    const side = s.side ?? "head";
    const ours = side === "head" ? headPaths.has(s.path) : basePaths.has(s.path);
    if (!ours) {
      continue;
    }
    if (s.reason === "unsupported-language") {
      if (py(s.path) && !python.some((p) => p.path === s.path)) {
        python.push(s);
      }
    } else if (side === "head") {
      if (isTestCode(s.path)) {
        head.push(s);
      }
    } else if (isTestCode(s.path) && !headUnread.has(s.path)) {
      base.push(s);
    }
  }
  const byPath = (a: TamperSkippedFile, b: TamperSkippedFile) => (a.path < b.path ? -1 : 1);
  return { python: python.sort(byPath), head: head.sort(byPath), base: base.sort(byPath) };
}

const listed = (files: readonly TamperSkippedFile[]) => {
  const shown = files
    .slice(0, 5)
    .map((f) => f.path)
    .join(", ");
  return `${shown}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
};

const NOT_READ: Readonly<Record<string, string>> = {
  "parse-error": "does not parse",
  "too-large": "is over the size cap",
  encoding: "is not text",
};

/** Why a head version was not read: the helper's own words for a file that broke it. */
function notReadWhy(f: TamperSkippedFile): string {
  const detail = f.detail ?? "";
  if (detail.startsWith(HELPER_FAILED_ON) || detail.startsWith(HELPER_NOT_REACHED)) {
    return detail;
  }
  return NOT_READ[f.reason] ?? "could not be read";
}

/** The WF-E326 and WF-E327 causes for `gaps`, with their class by cause (R-PM4). */
export function tamperGapCauses(
  gaps: TamperGaps,
  tamper: Pick<TamperResult, "runnerInputs">,
  /** Why the CLI's --python could not read them (PS-24), or null. */
  flagNote: string | null = null,
  context: Context = "cli",
): Causes {
  const causes: CauseInput[] = [];
  const findings: TamperFinding[] = [];
  if (gaps.python.length > 0) {
    const failed = gaps.python.find((f) => !(f.detail ?? "").startsWith("no Python interpreter"));
    const why =
      failed === undefined
        ? `no Python 3.10 or newer was found${flagNote === null ? "" : `; ${flagNote}`}`
        : `the Python tamper helper failed or timed out (${(failed.detail ?? "").slice(0, 160)})`;
    const message = `the tamper rules could not read ${gaps.python.length} changed Python test file(s) (${listed(gaps.python)}): ${why}`;
    const byInputs = classifyByCause({ code: "WF-E326", message }, tamper.runnerInputs);
    causes.push({
      code: "WF-E326",
      message,
      // Only the CLI has --python (PS-24); the hook and the Action read PATH and system folders.
      hint:
        context === "cli"
          ? "install Python 3.10 or newer and put it on PATH, or pass --python with one outside the repository, then re-run `wouldfail`"
          : "install Python 3.10 or newer where this run finds it (PATH, or a system folder in the Action), then re-run",
      // Environment only when no interpreter was found. The helper parses the PR's own test
      // files, so a crash or timeout of it can be caused by the change: class repo (watchdog).
      errorClass: byInputs.finding === null && failed === undefined ? "environment" : "repo",
      changedInput: null,
    });
    if (byInputs.finding !== null) {
      findings.push(byInputs.finding);
    }
  }
  if (gaps.head.length > 0) {
    const reasons = gaps.head
      .slice(0, 5)
      .map((f) => `${f.path} ${notReadWhy(f)}`)
      .join("; ");
    causes.push({
      code: "WF-E327",
      message: `${gaps.head.length} changed test file(s) could not be read by the tamper rules: ${reasons}${gaps.head.length > 5 ? "; and more" : ""}`,
      errorClass: "repo",
      changedInput: null,
    });
  }
  return { causes, findings };
}

/** The warning for a test file whose base version could not be compared (rulings 2026-12-22). */
export function baseGapFindings(gaps: TamperGaps): TamperFinding[] {
  return gaps.base.map((f) => ({
    rule: "T-UNREAD",
    severity: "warn" as const,
    file: f.path,
    line: 0,
    span: "file" as const,
    baseLine: null,
    message: `the base version of this test file ${NOT_READ[f.reason] ?? "could not be read"}, so the change could not be compared with it; rules on the new version still ran`,
    evidence: (f.detail ?? "").slice(0, 160),
    fix: "Check by hand that no test or assertion was removed or weakened; later changes compare normally.",
  }));
}

/**
 * WF-E326 for `doctor` (before a real check): the unread Python tamper inputs and their cause,
 * or null when every Python tamper input can be read. Runs the tamper engine, which probes the
 * interpreter (`python -I -S`) and runs no test.
 */
export function pythonTamperReadiness(
  analysis: ScopeAnalysis,
  context: Context,
  deps: Pick<CheckDeps, "fs" | "proc" | "env" | "tmp">,
  flag: string | null = null,
): { readonly files: string[]; readonly cause: CauseInput } | null {
  // The same candidates as a real run, the --python flag included (PS-24), so doctor agrees.
  const tamper = tamperFor(analysis, context, deps, flag);
  const gaps = tamperGaps(analysis, tamper);
  const note = flagPythonCandidate(flag, context, deps.fs, analysis.repo.root).note;
  const cause = tamperGapCauses({ ...gaps, head: [], base: [] }, tamper, note, context).causes[0];
  return cause === undefined ? null : { files: gaps.python.map((f) => f.path), cause };
}

/** The tamper engine over the scoped change (02 §2.10): static, git reads and the helper only. */
export function tamperFor(
  analysis: ScopeAnalysis,
  context: Context,
  deps: Pick<CheckDeps, "fs" | "proc" | "env" | "tmp" | "pythons">,
  flag: string | null = null,
): TamperResult {
  return analyzeTamper(analysis, { context, python: factsPort(analysis, context, deps, flag) });
}

function isErrorCode(code: string): code is ErrorCode {
  return code.startsWith("WF-E") && code in ERROR_CATALOGUE;
}

/** A report notice: a catalogue code and its one-line message. */
interface Notice {
  readonly code: string;
  readonly message: string;
}

interface Causes {
  readonly causes: CauseInput[];
  /** `T08.unmeasurable` from the tamper engine's runner inputs (R-PM4). */
  readonly findings: TamperFinding[];
}

/**
 * The execution error as a report cause. R-PM4: when the change altered the runner or
 * interpreter input the error depends on, the tamper engine's finding names the key and line;
 * otherwise the executor's own signal (a changed lockfile, version file or seed size) stands.
 */
export function causesOf(summary: ExecutionSummary | null, tamper: TamperResult): Causes {
  const error = summary?.error ?? null;
  if (error === null) {
    return { causes: [], findings: [] };
  }
  const code: ErrorCode = isErrorCode(error.code) ? error.code : "WF-E401";
  const details =
    error.details.length > 0 ? `\n${error.details.map((d) => `  ${d}`).join("\n")}` : "";
  // D2-M1: the ids behind a red or flaky baseline reach `failingTests` and `failingTestCount`.
  const base = {
    code,
    message: `${error.message}${details}`,
    hint: error.hint,
    ...(error.failingTests === undefined ? {} : { failingTests: error.failingTests }),
  };
  const byInputs =
    code === "WF-E308"
      ? null
      : classifyByCause({ code, message: error.message }, tamper.runnerInputs);
  if (byInputs?.finding != null) {
    return {
      causes: [{ ...base, errorClass: "repo", changedInput: null }],
      findings: [byInputs.finding],
    };
  }
  return {
    causes: [
      {
        ...base,
        errorClass: error.errorClass,
        changedInput:
          error.finding === null ? null : { path: error.finding.file, what: error.finding.message },
      },
    ],
    findings: [],
  };
}

/** The package root that ran a file: the longest runner package that contains it. */
function packageFor(file: string, packages: readonly string[]): string {
  return (
    [...packages]
      .sort((a, b) => b.length - a.length)
      .find((pkg) => pkg === "" || file.startsWith(`${pkg}/`)) ?? ""
  );
}

function executionInput(change: ChangePlan, summary: ExecutionSummary): ExecutionInput | null {
  if (summary.error !== null) {
    return null;
  }
  const packages = summary.runners.map((r) => r.package);
  const byId = new Map(
    [...change.plan.mutants, ...(change.plan.reserve ?? [])].map((m) => [m.id, m]),
  );
  const outcomes = new Map<string, MutantOutcome>();
  for (const [id, e] of summary.mutants) {
    const file = byId.get(id)?.file ?? "";
    outcomes.set(id, {
      status: e.status,
      statusReason: e.statusReason,
      package: packageFor(file, packages),
      tests: e.tests,
      coveringTests: e.coveringTests,
      killedBy: e.killedBy,
      failureMessage: e.failureMessage,
      durationMs: e.durationMs,
      failingTests: e.failingTests,
      failingTestsComplete: e.failingTestsComplete,
      escalated: e.escalated === true,
    });
  }
  // P4-R2: a changed source file whose dispatched mutants no selected test reaches.
  const perFile = new Map<string, boolean>();
  for (const id of change.plan.dispatch) {
    const file = byId.get(id)?.file;
    const status = summary.mutants.get(id)?.status;
    if (file !== undefined) {
      perFile.set(file, (perFile.get(file) ?? true) && status === "uncovered");
    }
  }
  const noCoveringTests = [...perFile]
    .filter(([, none]) => none)
    .map(([file]) => file)
    .sort();
  const droppedWhy = (summary.droppedWaves ?? []).map((w) => w.why);
  return {
    outcomes,
    canaries: summary.canaries,
    anomalies: summary.anomalies,
    noCoveringTests,
    ...(droppedWhy.length === 0 ? {} : { droppedWhy }),
  };
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * FD-2 (R-PM6): the planner's compile checks are synchronous, so a JavaScript signal handler
 * cannot run until they end. For that window the process's own handlers are set aside and the
 * signals take their default action: the process ends at once (as a signal death, which a shell
 * reports as 128 + n), and the planning reaper started with the Python front end kills the
 * helper child and deletes the run root. The handlers are back before anything else runs.
 */
export function withDefaultSignals<T>(work: () => T): T {
  const saved = STOP_SIGNALS.map((signal) => [signal, process.listeners(signal)] as const);
  for (const signal of STOP_SIGNALS) {
    process.removeAllListeners(signal);
  }
  try {
    return work();
  } finally {
    for (const [signal, listeners] of saved) {
      for (const listener of listeners) {
        process.on(signal, listener);
      }
    }
  }
}

/** The cause `runCheck` turns into `{ kind: "interrupted" }`. */
const INTERRUPTED_CAUSE = {
  code: "interrupted",
  message: "interrupted",
  hint: "",
  errorClass: "internal" as const,
  details: [],
  finding: null,
};

/**
 * P4-F3 (R-PM6): the Python helper works on every changed file before the synchronous planner,
 * without blocking. A signal meanwhile kills the helper child and removes the front end's root
 * (helper copy and source copies) before the process exits; once the engine starts, its control
 * takes the slot over and the reaper holds the root.
 */
export async function prepareInterruptibly(
  analysis: ScopeAnalysis,
  front: PythonFrontEnd,
  deps: Pick<CheckDeps, "onInterrupt">,
): Promise<boolean> {
  const py = await import("./python.ts");
  const abort = new AbortController();
  deps.onInterrupt?.(() => {
    abort.abort();
    front.close();
  });
  return py.preparePython(analysis, front, abort.signal);
}

/** Interpreter refusals that are the run's cause, not a crash (WF-E323, floors, no pytest). */
const PYTHON_REFUSALS: readonly string[] = ["WF-E304", "WF-E305", "WF-E323"];

/** What core/python.ts needs from a surface. */
export function pythonDeps(
  options: Pick<CheckOptions, "context" | "python">,
  deps: Pick<CheckDeps, "fs" | "proc" | "env" | "tmp" | "logger" | "fault">,
): PythonDeps {
  const helperFault = helperFaultOf(deps.fault);
  return {
    ...(helperFault === null ? {} : { helperFault }),
    fs: deps.fs,
    proc: deps.proc,
    env: deps.env,
    tmp: deps.tmp,
    logger: deps.logger,
    context: options.context,
    flagPython: options.python ?? null,
  };
}

/**
 * Opens the Python front end when a changed `.py` source is in scope, runs the check, and closes
 * it. An interpreter refusal is the run's single cause (nothing is generated or run).
 */
async function generateAndExecute(
  analysis: ScopeAnalysis,
  options: CheckOptions,
  deps: CheckDeps,
  stage: Stage,
): Promise<void> {
  const py = await import("./python.ts");
  let front: PythonFrontEnd | null = null;
  if (py.needsPython(analysis)) {
    try {
      front = py.openPython(analysis, pythonDeps(options, deps));
    } catch (error: unknown) {
      if (error instanceof WouldfailError && PYTHON_REFUSALS.includes(error.code)) {
        const changed = [
          ...analysis.scope.files.map((f) => f.path),
          ...analysis.scope.skipped.map((s) => s.path),
          ...analysis.scope.deleted,
        ];
        stage.summary = py.failedSummary(py.pythonFailure(error, changed));
        return;
      }
      throw error;
    }
    stage.python = front.reported;
  }
  try {
    if (front !== null && !(await prepareInterruptibly(analysis, front, deps))) {
      stage.summary = py.failedSummary(INTERRUPTED_CAUSE);
      return;
    }
    await planAndExecute(analysis, options, deps, stage, front);
  } finally {
    front?.close();
  }
}

async function planAndExecute(
  analysis: ScopeAnalysis,
  options: CheckOptions,
  deps: CheckDeps,
  stage: Stage,
  front: PythonFrontEnd | null,
): Promise<void> {
  const py = await import("./python.ts");
  let t = deps.monotonic();
  const generators = await loadGenerators(analysis, front?.generator ?? null);
  const change =
    front === null || deps.onInterrupt === undefined
      ? planChange(analysis, generators)
      : withDefaultSignals(() => planChange(analysis, generators));
  stage.change = change;
  const exec = await import("./execute.ts");
  stage.phases.generate = Math.round(deps.monotonic() - t);
  if (change.parseErrors.length > 0) {
    // P3B-2: the verdict is an error either way, so nothing runs.
    stage.analysisFailures = [
      ...exec.jsAnalysisFailures(analysis, change),
      ...(front === null ? [] : py.pythonAnalysisFailures(analysis, change, front)),
    ];
    return;
  }
  const settings = exec.executionSettings(analysis, options.context, {
    noStrictBaseline: options.noStrictBaseline,
    noBail: options.noBail,
    keepSandbox: options.keepSandbox,
    isolateHome: options.isolateHome,
  });
  const configured = (analysis.config.values.get("budget") as number | undefined) ?? 300;
  const budget = Math.min(configured, options.maxBudgetSec ?? configured);
  t = deps.monotonic();
  const control = exec.newControl();
  deps.onInterrupt?.(() => control.interrupt());
  stage.summary = await exec.executeChange(
    {
      analysis,
      context: options.context,
      change,
      settings,
      deadline: deps.started + budget * 1000,
    },
    {
      fs: deps.fs,
      logger: deps.logger,
      env: deps.env,
      tmp: deps.tmp,
      monotonic: deps.monotonic,
      control,
      ...(front === null ? {} : { python: py.pythonRun(front) }),
      ...(deps.spawn === undefined ? {} : { spawn: deps.spawn }),
      ...(deps.progress === undefined ? {} : { progress: deps.progress }),
      ...(deps.fault === TOUCH_USER_TREE || deps.fault === MID_MUTANT ? { fault: deps.fault } : {}),
    },
  );
  const timing = stage.summary.timing;
  stage.phases.sandbox = timing.seedMs;
  stage.phases.baseline = timing.baselineMs;
  stage.phases.mutants = Math.max(
    0,
    Math.round(deps.monotonic() - t) - timing.seedMs - timing.baselineMs,
  );
  for (const warning of stage.summary.warnings) {
    deps.warn(warning);
  }
}

function newStage(scopeMs: number): Stage {
  return {
    change: null,
    python: null,
    summary: null,
    analysisFailures: [],
    phases: { scope: scopeMs, generate: 0, sandbox: 0, baseline: 0, mutants: 0, report: 0 },
  };
}

/**
 * Review M3 (TC-MUT-053): report ids stay contiguous. Escalation candidates are numbered after
 * the plan's mutants at plan time, but only the ones that ran are reported, so they are renumbered
 * `m<N+1>`... in their priority order, and the rest are dropped from the plan.
 */
export function compactEscalations(
  change: ChangePlan,
  summary: ExecutionSummary,
): { readonly change: ChangePlan; readonly summary: ExecutionSummary } {
  const ran = (change.plan.reserve ?? []).filter((m) => summary.mutants.get(m.id)?.escalated);
  const base = change.plan.mutants.length;
  const renamed = new Map(ran.map((m, i) => [m.id, `m${base + i + 1}`]));
  const reserve = ran.map((m) => ({ ...m, id: renamed.get(m.id) ?? m.id }));
  const mutants = new Map<string, MutantExecution>();
  const reserveIds = new Set((change.plan.reserve ?? []).map((m) => m.id));
  for (const [id, e] of summary.mutants) {
    if (!reserveIds.has(id)) {
      mutants.set(id, e);
    } else if (renamed.has(id)) {
      mutants.set(renamed.get(id) as string, e);
    }
  }
  // PE-14: a line whose only mutant was an escalation got one after all.
  const reached = new Set(ran.map((m) => `${m.file}:${m.line}`));
  const files = change.files.map((f) => ({
    ...f,
    uncovered: f.uncovered.filter((u) => !reached.has(`${f.path}:${u.line}`)),
    reason: ran.some((m) => m.file === f.path) ? null : f.reason,
  }));
  return {
    change: { ...change, files, plan: { ...change.plan, reserve } },
    summary: { ...summary, mutants },
  };
}

/**
 * P4-D15: the caller's own decision when it passes one; in the hook otherwise, its block at the
 * resolved `hook.blockOn` (the hook always exits 0, so an exit code could never differ).
 */
export function decisionFor(
  analysis: ScopeAnalysis,
  options: CheckOptions,
): { decision?: (verdict: Verdict) => string } {
  if (options.decision !== undefined) {
    return { decision: options.decision };
  }
  if (options.context !== "hook") {
    return {};
  }
  const blockOn = analysis.config.values.get("hook.blockOn") === "fail" ? "fail" : "warn";
  return { decision: (v) => hookBlocks(v, blockOn) };
}

type Built = ReturnType<typeof buildReport>;

/**
 * Rulings 2026-12-22: a test file the tamper rules could not read never leaves a clean result.
 * Base-only gaps are a warning; head gaps (WF-E327) and a missing Python helper (WF-E326) turn a
 * would-be PASS or WARN into NOT MEASURED, and a FAIL stands with a notice that names them.
 */
function withReadGaps(
  analysis: ScopeAnalysis,
  tamper: TamperResult,
  own: Causes,
  build: (causes: Causes, readGaps?: readonly Notice[]) => Built,
  warn: (text: string) => void,
  flagNote: string | null,
  context: Context,
): Built {
  const gaps = tamperGaps(analysis, tamper);
  const withBase = { ...own, findings: [...own.findings, ...baseGapFindings(gaps)] };
  const built = build(withBase);
  const gap = tamperGapCauses(gaps, tamper, flagNote, context);
  if (gap.causes.length === 0) {
    return built;
  }
  const findings = [...withBase.findings, ...gap.findings];
  if (own.causes.length > 0) {
    // Already NOT MEASURED (a broken test usually reddens the baseline too): name the gap as
    // well, so the report says the test file itself could not be read (QA, TC-TMP-2228).
    return build({ causes: [...own.causes, ...gap.causes], findings });
  }
  if (built.report.summary.verdict !== "fail") {
    return build({ causes: gap.causes, findings });
  }
  // The FAIL stands, and every output says which test files no tamper rule read: a notice with
  // the code, the files and the reason (the study tells fully read PRs apart by it).
  const readGaps = gap.causes.map((cause) => ({
    code: cause.code,
    message: `${cause.message}; the result is FAIL from the other files`,
  }));
  for (const notice of readGaps) {
    warn(`${notice.code}: ${notice.message}`);
  }
  return build({ ...withBase, findings }, readGaps);
}

/** R-WD8 backstop: the named findings plus changed lines from base source that nothing measured or named. */
function withBackstop<F extends Parameters<typeof backstopFindings>[2][number]>(
  analysis: ScopeAnalysis,
  stage: Stage,
  named: readonly F[],
  errored: boolean,
) {
  return [...named, ...backstopFindings(analysis.scope, stage.change, named, errored)];
}

function finish(
  analysis: ScopeAnalysis,
  options: CheckOptions,
  deps: CheckDeps,
  raw: Stage,
  tamper: TamperResult,
): CheckOutcome {
  const compacted =
    raw.change === null || raw.summary === null
      ? null
      : compactEscalations(raw.change, raw.summary);
  const stage: Stage =
    compacted === null ? raw : { ...raw, change: compacted.change, summary: compacted.summary };
  const reportStart = deps.monotonic();
  const runners = stage.summary?.runners ?? [];
  const own = causesOf(stage.summary, tamper);
  const notices = runNotices(analysis, options, stage, deps.logger);
  const build = ({ causes, findings }: Causes, readGaps: readonly Notice[] = []) =>
    buildReport({
      redact: reportRedactor(analysis, deps.env),
      context: options.context,
      settings: reportSettings(analysis.config.values, options.context),
      ...decisionFor(analysis, options),
      range: analysis.range,
      policySource: analysis.config.policySource,
      concurrency: Math.max(1, stage.summary?.concurrency ?? 1),
      environment: {
        node: `node ${process.version.replace(/^v/, "")}`,
        python: stage.python?.python ?? null,
        pythonVersion: stage.python?.pythonVersion ?? null,
        platform: `${process.platform}-${process.arch}`,
        packages: runners.map((r) => ({
          root: r.package,
          runner: r.runner,
          runnerVersion: r.version,
          selection: "related" as const,
        })),
      },
      scope: analysis.scope,
      generation: stage.change,
      analysisFailures: stage.analysisFailures ?? [],
      execution:
        stage.change === null || stage.summary === null
          ? null
          : executionInput(stage.change, stage.summary),
      ...(stage.summary === null ? {} : { canaries: stage.summary.canaries }),
      tamper: withBackstop(analysis, stage, [...tamper.findings, ...findings], causes.length > 0),
      tamperIncludesScopeFindings: true,
      changedTests: tamper.changedTests,
      errors: causes,
      startedAt: deps.startedAt,
      noBail: stage.summary?.noBail === true,
      notices: [...readGaps, ...notices],
      timing: {
        totalMs: Math.round(deps.monotonic() - deps.started),
        phases: { ...stage.phases, report: Math.round(deps.monotonic() - reportStart) },
      },
    });
  const flagNote = flagPythonCandidate(
    options.python ?? null,
    options.context,
    deps.fs,
    analysis.repo.root,
  ).note;
  const built = withReadGaps(analysis, tamper, own, build, deps.warn, flagNote, options.context);
  // P4-D15: the report decided the unknowns could not change the outcome; say how many there were.
  for (const advisory of built.advisories) {
    deps.logger.advisory(advisory);
  }
  return { kind: "report", report: built.report, exitCode: built.exitCode };
}

/**
 * TC-SEC-124: the redactor the report model applies to every free-text field, the same one the
 * run uses for captured output (token formats, PEM keys, JWTs, and the parent values of the env
 * names the allowlist drops or the user passed as secrets).
 */
function reportRedactor(
  analysis: ScopeAnalysis,
  env: Readonly<Record<string, string | undefined>>,
): (text: string) => string {
  const pass = (analysis.config.values.get("env.pass") as readonly string[] | undefined) ?? [];
  const passed = buildChildEnv({ parent: env, pass, fixed: {} });
  return createRedactor(secretValuesOf(env, passed.dropped, passed.secretPassed));
}

/** The report's run notices: WF-W209, WF-W212 and WF-W220, each also logged. */
function runNotices(
  analysis: ScopeAnalysis,
  options: CheckOptions,
  stage: Stage,
  logger: Logger,
): Notice[] {
  return [
    ...declaredNodeNotices(analysis, logger),
    ...realHomeNotices(options, stage, logger),
    ...textCanaryNotices(stage, logger),
  ];
}

/**
 * WF-W212 (PE-24): the tests ran with the real HOME, which nothing resets between runs, so a test
 * could keep state there that the documented exception does not cover. A notice in the report
 * and the log, never a failure. The Action always isolates HOME; `--isolate-home` does elsewhere.
 */
function realHomeNotices(
  options: CheckOptions,
  stage: Stage,
  logger: Logger,
): Array<{ code: "WF-W212"; message: string }> {
  const isolated = options.isolateHome ?? options.context === "action";
  // Only when a test process actually ran with that HOME: a stop before any test (no runner, no
  // Python with pytest) ran nothing there, so the notice would be false.
  if (isolated || (stage.summary?.testProcesses ?? 0) === 0) {
    return [];
  }
  const message =
    "the tests ran with your real HOME, which is not reset between runs, so a test that keeps state there is not covered; pass --isolate-home to give every run an empty HOME";
  logger.advisory(advisoryOf("WF-W212", message));
  return [{ code: "WF-W212", message }];
}

/**
 * WF-W209: the change made the project's declared Node exclude the Node that ran the JS tests
 * (owner ruling on N-PM-9). A notice in the report and the log, never a failure.
 */
function declaredNodeNotices(
  analysis: ScopeAnalysis,
  logger: Logger,
): Array<{ code: "WF-W209"; message: string }> {
  const running = parseNodeVersion(process.version);
  if (
    running === null ||
    !analysis.scope.files.some((f) => f.language === "ts" || f.language === "js")
  ) {
    return [];
  }
  const message = declaredNodeNotice(
    analysis.source.readBase(NODE_DECLARATIONS),
    analysis.source.readHead(NODE_DECLARATIONS),
    running,
  );
  if (message === null) {
    return [];
  }
  logger.advisory(advisoryOf("WF-W209", message));
  return [{ code: "WF-W209", message }];
}

/**
 * WF-W220 (PE-53): breaks ran but no text canary could be placed anywhere in the change (every
 * changed line is a shape no text edit covers: a call, member-only arithmetic, a condition), so a
 * test that compares the source of a single line is checked by tamper rule T11 alone. A notice,
 * never a failure; statement canaries still ran. Each run in the CLI and report; never in the
 * hook's text to the agent (REPORT_ONLY, DECISIONS 2026-12-25), only in its last-report.json.
 */
export function textCanaryNotices(
  stage: Pick<Stage, "summary" | "change">,
  logger: Logger,
): Array<{ code: "WF-W220"; message: string }> {
  const summary = stage.summary;
  if (summary === null || summary.error !== null || summary.textCanaries !== 0) {
    return [];
  }
  const ran = new Set(
    [...summary.mutants]
      .filter(([, e]) => e.status === "killed" || e.status === "survived" || e.status === "timeout")
      .map(([id]) => id),
  );
  const files = [
    ...new Set((stage.change?.plan.mutants ?? []).filter((m) => ran.has(m.id)).map((m) => m.file)),
  ].sort();
  if (files.length === 0) {
    return [];
  }
  const shown =
    files.length > 3
      ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`
      : files.join(", ");
  const message = `no text canary could be placed for this change (${shown}); tests that compare its source text line by line are checked by rule T11 alone`;
  logger.advisory(advisoryOf("WF-W220", message));
  return [{ code: "WF-W220", message }];
}

/**
 * The report for a change scope alone cannot measure (OQ-02): synchronous, nothing generated or
 * run, tamper included. Null when scope does not stop the run.
 */
export function checkScopeStop(
  analysis: ScopeAnalysis,
  options: CheckOptions,
  deps: CheckDeps,
  scopeMs: number,
): CheckOutcome | null {
  if (!scopeStops(analysis.scope)) {
    return null;
  }
  return finish(
    analysis,
    options,
    deps,
    newStage(scopeMs),
    tamperFor(analysis, options.context, deps, options.python ?? null),
  );
}

/** The whole check. Tamper runs first: it is static and needs nothing the run builds. */
export async function runCheck(
  analysis: ScopeAnalysis,
  options: CheckOptions,
  deps: CheckDeps,
  scopeMs: number,
): Promise<CheckOutcome> {
  const stopped = checkScopeStop(analysis, options, deps, scopeMs);
  if (stopped !== null) {
    return stopped;
  }
  const stage = newStage(scopeMs);
  const tamper = tamperFor(analysis, options.context, deps, options.python ?? null);
  await generateAndExecute(analysis, options, deps, stage);
  if (stage.summary?.error?.code === "interrupted") {
    return { kind: "interrupted" };
  }
  return finish(analysis, options, deps, stage, tamper);
}

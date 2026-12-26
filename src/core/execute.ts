/**
 * The pipeline's execution half (02 §2.5-§2.8): from a scoped, planned change to per-mutant
 * execution results. Shares core/pipeline.ts's import rights (build note PR-3A-1) so the two
 * halves can change independently. It gathers what only git knows (the seed list, the head
 * materialisation), resolves the execution settings from the effective config, and hands the
 * classifier to the engine.
 */
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { canaryPassed, classifyRun, confirmKill, needsConfirmation } from "../classify/status.ts";
import { availableMemory } from "../exec/host.ts";
import { procTableFor } from "../exec/procs.ts";
import { nodeSpawnPort } from "../exec/spawn.ts";
import { createGit, type Git, nodeBinaryProbe } from "../git/exec.ts";
import { materializeHead } from "../git/materialize.ts";
import { ignoredList, initSandboxRepo, seedList, untrackedList } from "../git/seed.ts";
import { parseJs } from "../lang/js/parse.ts";
import type { ChangePlan } from "../mutate/change.ts";
import { execute } from "../runners/engine.ts";
import type { PythonRun } from "../runners/py-run.ts";
import { type ExecuteSettings, ExecutionControl } from "../runners/run-context.ts";
import { globMatcher } from "../scope/patterns.ts";
import type { AnalysisFailureInput } from "../score/causes.ts";
import { advisoryOf } from "./errors.ts";
import type { Logger } from "./log.ts";
import type { ScopeAnalysis } from "./pipeline.ts";
import type { SpawnPort, TreeFs } from "./ports.ts";
import type { RunProgress } from "./progress.ts";
import type { Classifier, ExecutionSummary } from "./run-types.ts";
import { resolveTrustedBinary } from "./trusted-bin.ts";
import { type Context, WORKTREE } from "./types.ts";
import { VERSION } from "./version.ts";

export const CLASSIFIER: Classifier = {
  classify: classifyRun,
  needsConfirmation,
  confirmKill,
  canaryPassed,
};

/** A control the CLI's signal handlers can interrupt (R-PM6). */
export function newControl(): ExecutionControl {
  return new ExecutionControl();
}

/** Flags that are not config keys (R-WD3, the no-bail spec). */
export interface ExecutionFlags {
  readonly noStrictBaseline: boolean;
  readonly noBail: boolean;
  readonly keepSandbox: boolean;
  readonly isolateHome: boolean | null;
}

/** Settings from the effective config and the run flags. Hook and Action ignore the local-only ones. */
export function executionSettings(
  analysis: ScopeAnalysis,
  context: Context,
  flags: ExecutionFlags,
): ExecuteSettings {
  const values = analysis.config.values;
  const local = context === "cli";
  return {
    runner: (values.get("runner") as ExecuteSettings["runner"] | undefined) ?? "auto",
    cmd: (values.get("cmd") as string | null | undefined) ?? null,
    concurrency: (values.get("concurrency") as number | "auto" | undefined) ?? "auto",
    timeoutFactor: (values.get("timeoutFactor") as number | undefined) ?? 3,
    minTimeoutSec: (values.get("minTimeout") as number | undefined) ?? 2,
    passEnv: (values.get("env.pass") as readonly string[] | undefined) ?? [],
    isolateHome: flags.isolateHome ?? context === "action",
    strictBaseline: !(local && flags.noStrictBaseline),
    noBail: local && flags.noBail,
    keepSandbox: flags.keepSandbox,
    selection: values.get("selection") === "all" ? "all" : "related",
  };
}

export interface ExecuteChangeDeps {
  readonly fs: TreeFs;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tmp: string;
  readonly monotonic: () => number;
  readonly spawn?: SpawnPort;
  readonly control?: ExecutionControl;
  readonly fault?: "touch-user-tree" | "mid-mutant" | null;
  /** Python inputs (core/python.ts) when the change has Python source. */
  readonly python?: PythonRun;
  /** DX-7 progress hooks (the CLI only). */
  readonly progress?: RunProgress;
}

export interface ExecuteChangeRequest {
  readonly analysis: ScopeAnalysis;
  readonly context: Context;
  readonly change: ChangePlan;
  readonly settings: ExecuteSettings;
  /** Monotonic ms of the global deadline (FR-24; it covers the baseline too, R-PM7). */
  readonly deadline: number;
}

/**
 * SEC-43 and SEC-22 seed options: ignored files named by `sandbox.copyIgnored` (each path logged,
 * never its content), the WF-W201 notice for an untracked `.env*`, and `sandbox.git`.
 */
function seedOptions(
  git: Git,
  request: ExecuteChangeRequest,
  deps: ExecuteChangeDeps,
): { readonly copied: readonly string[]; readonly gitInit: ((dir: string) => void) | null } {
  const values = request.analysis.config.values;
  const copyGlobs = (values.get("sandbox.copyIgnored") as readonly string[] | undefined) ?? [];
  const copied = copyGlobs.length === 0 ? [] : ignoredList(git).filter(globMatcher(copyGlobs));
  for (const path of copied) {
    // SEC-43: each copied ignored path is named, never its content.
    deps.logger.event("phase.done", { phase: "copy-ignored", path });
  }
  const envFiles = untrackedList(git).filter((p) => /^\.env/.test(p.slice(p.lastIndexOf("/") + 1)));
  if (envFiles.length > 0) {
    deps.logger.advisory(
      advisoryOf(
        "WF-W201",
        `untracked ${envFiles.join(", ")} is not gitignored and was copied into the sandboxes`,
      ),
    );
  }
  if (values.get("sandbox.git") !== true) {
    return { copied, gitInit: null };
  }
  const gitInit = (dir: string) =>
    initSandboxRepo(
      createGit({ cwd: dir, context: request.context, logger: deps.logger, parentEnv: deps.env }),
    );
  return { copied, gitInit };
}

/** Runs the plan's dispatched mutants. Cannot-measure conditions come back in `error`. */
export async function executeChange(
  request: ExecuteChangeRequest,
  deps: ExecuteChangeDeps,
): Promise<ExecutionSummary> {
  const { analysis } = request;
  const repo = analysis.repo;
  const git = createGit({
    cwd: repo.root,
    context: request.context,
    logger: deps.logger,
    parentEnv: deps.env,
  });
  const spawn = deps.spawn ?? nodeSpawnPort;
  const changedPaths = [
    ...analysis.scope.files.map((f) => f.path),
    ...analysis.scope.skipped.map((s) => s.path),
    ...analysis.scope.deleted,
  ];
  const head = analysis.range.head;
  const seed = seedOptions(git, request, deps);
  return execute(
    {
      repo: deps.fs.realpath(repo.root) ?? repo.root,
      gitDir: repo.gitDir,
      context: request.context,
      seedFiles: [...new Set([...seedList(git), ...seed.copied])].sort(),
      addedCount: changedPaths.length,
      changedPaths,
      addedPaths: analysis.diff.filter((f) => f.status === "added").map((f) => f.path),
      mutants: request.change.plan.mutants,
      dispatch: request.change.plan.dispatch,
      escalation: {
        reserve: request.change.plan.reserve ?? [],
        budget: request.change.plan.caps.maxMutants - request.change.plan.dispatch.length,
      },
      settings: request.settings,
      ...(head === WORKTREE
        ? {}
        : { materialize: (dir: string) => materializeHead(git, head, dir, deps.fs) }),
      ...(seed.gitInit === null ? {} : { gitInit: seed.gitInit }),
      deadline: request.deadline,
      ...(deps.python === undefined ? {} : { python: deps.python }),
    },
    {
      fs: deps.fs,
      spawn,
      procs: procTableFor(
        process.platform,
        spawn,
        existsSync,
        // R-PM3: in the Action, `ps` comes from the trusted system directories only.
        request.context === "action"
          ? resolveTrustedBinary("ps", deps.env, nodeBinaryProbe)
          : undefined,
      ),
      classifier: CLASSIFIER,
      logger: deps.logger,
      parentEnv: deps.env,
      tmp: deps.tmp,
      nodeBinary: process.execPath,
      host: {
        cpus: availableParallelism(),
        freeMemory: await availableMemory(process.platform, spawn),
        uid: process.getuid?.() ?? 0,
      },
      version: VERSION,
      monotonic: deps.monotonic,
      ...(deps.fault === undefined ? {} : { fault: deps.fault }),
      ...(deps.progress === undefined ? {} : { progress: deps.progress }),
    },
    deps.control ?? new ExecutionControl(),
  );
}

/**
 * WF-E322 for TS/JS files that fail to parse at head (P2-W3, P4-W1): always class `repo` (a
 * syntax error at head), with a T08 error when the file parsed at base (R-WD6), so the change is
 * named as what made it unanalysable.
 */
export function jsAnalysisFailures(
  analysis: ScopeAnalysis,
  change: ChangePlan,
): AnalysisFailureInput[] {
  const js = change.parseErrors.filter((e) => /\.[cm]?[jt]sx?$/i.test(e.path));
  const base = analysis.source.readBase(js.map((e) => e.path));
  return js.map((failure) => {
    const bytes = base.get(failure.path);
    const parsedAtBase =
      bytes !== undefined &&
      parseJs(failure.path, bytes.toString("utf8").replace(/^﻿/, "")).kind === "ok";
    return {
      path: failure.path,
      message: failure.message,
      errorClass: "repo",
      finding: parsedAtBase
        ? {
            rule: "T08",
            severity: "error",
            file: failure.path,
            path: failure.path,
            message: `this change makes ${failure.path} unparsable, so its changed lines cannot be mutated`,
            line: 0,
            span: "file",
          }
        : null,
    };
  });
}

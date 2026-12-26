/**
 * The engine port of the Action's read-only job (ADR-09, W-38).
 *
 * `scope` is the static half (range, config from the base ref, scope, then the tamper engine):
 * the precheck step uses it before any install step, and analyze uses it to learn the base-ref
 * policy before it decides which inputs apply (R-PM9). It starts git and, when the change
 * touches Python, a system `python3` from the trusted directories for the stdlib-only facts
 * helper (PR5-9); without one the Python rules are deferred to analyze, and the outcome says so.
 *
 * `run` is the full check in Action context (`core/check.ts`: tamper, sandboxes, baseline,
 * mutants, verdict) and returns report v1, with `summary.error` set when the run cannot measure.
 */
import { tmpdir } from "node:os";
import type { ConfigLayer } from "../config/validate.ts";
import { pythonFactsFor, runCheck, systemPythons } from "../core/check.ts";
import { WouldfailError } from "../core/errors.ts";
import { nodeTreeFs, systemClock } from "../core/fs-port.ts";
import type { Logger } from "../core/log.ts";
import {
  analyzeScope,
  analyzeTamper,
  baseConfigMode,
  type ScopeAnalysis,
  spawnSyncPort,
} from "../core/pipeline.ts";
import type { FsPort, ProcPort } from "../core/ports.ts";
import type { ReportV1 } from "../core/report-types.ts";
import type { TamperFinding } from "../core/types.ts";

export interface EngineRequest {
  readonly cwd: string;
  /** Range SHAs from the trusted event (M-18): PR base/head, or push before/after. */
  readonly baseSha: string;
  readonly headSha: string;
  /** Policy inputs that tighten the base-ref policy (already filtered, R-PM9). */
  readonly flags: ConfigLayer;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fs: FsPort;
  readonly logger: Logger;
  readonly proc?: ProcPort;
  /** Tests only: the trusted Python candidates in place of the system directories (PS-22). */
  readonly pythons?: readonly string[];
}

/** PS-19: said in the log and the job summary when precheck could not read Python tests. */
export const PRECHECK_NO_PYTHON =
  "no system Python 3 (3.10 or newer) in /usr/bin, /bin, /usr/local/bin or /opt/homebrew/bin: the Python tamper rules run in the analyze step instead, before any test but after the install step, so code from the pull request could have influenced that result";

/** A tamper finding known before any install step (report v1 `tamper[]` shape). */
export type ScopeFindingRow = TamperFinding;

export interface ScopeOutcome {
  readonly analysis: ScopeAnalysis;
  /** The tamper engine's findings (scope T08 merged in, `T08.install` included). */
  readonly findings: readonly ScopeFindingRow[];
  /** What the static half could not do here, worded for the log (PR5-9: no system Python). */
  readonly notes: readonly string[];
}

export interface ActionEngine {
  scope(request: EngineRequest): ScopeOutcome | Promise<ScopeOutcome>;
  run(request: EngineRequest): Promise<ReportV1>;
  /**
   * The base ref's `mode`, read leniently when `scope` failed before the validated config was
   * known (P7-16); null when it cannot be told. An engine without it never knows the mode, so a
   * scope failure fails the step (fail closed).
   */
  baseMode?(request: BaseModeRequest): "gate" | "observe" | null;
}

export type BaseModeRequest = Pick<
  EngineRequest,
  "cwd" | "baseSha" | "env" | "fs" | "logger" | "proc"
>;

function analysisOf(request: EngineRequest, fs: FsPort): ScopeAnalysis {
  return analyzeScope(
    {
      cwd: request.cwd,
      range: null,
      context: "action",
      flags: request.flags,
      configPath: null,
      policyFrom: null,
      noStrictBaseline: false,
      pr: { baseSha: request.baseSha, headSha: request.headSha },
    },
    {
      fs,
      logger: request.logger,
      env: request.env,
      ...(request.proc === undefined ? {} : { proc: request.proc }),
    },
  );
}

const touchesPython = (analysis: ScopeAnalysis) =>
  analysis.diff.some((f) => f.path.endsWith(".py") || f.oldPath?.endsWith(".py") === true);

/**
 * Scope and tamper with no install-time code (R-PM3). Python facts come only from a system
 * `python3` in the trusted directories, run `-I -S` (PR5-9).
 */
export function scopeWithGit(request: EngineRequest): ScopeOutcome {
  const analysis = analysisOf(request, request.fs);
  const notes: string[] = [];
  let python = null;
  if (touchesPython(analysis)) {
    // PS-18: every trusted directory in turn, never PATH: no code from the PR has run yet.
    python = pythonFactsFor(request.pythons ?? systemPythons(request.env), {
      fs: request.fs,
      proc: request.proc ?? spawnSyncPort,
      cwd: request.fs.realpath(tmpdir()) ?? tmpdir(),
    });
    if (python === null) {
      notes.push(PRECHECK_NO_PYTHON);
    }
  }
  const tamper = analyzeTamper(analysis, { context: "action", python });
  return { analysis, findings: tamper.findings, notes };
}

/** One signal stops the run: sandboxes are trashed and children reaped (R-PM6). */
function onSignal(stop: () => void): () => void {
  const handler = () => stop();
  process.once("SIGTERM", handler);
  process.once("SIGINT", handler);
  return () => {
    process.off("SIGTERM", handler);
    process.off("SIGINT", handler);
  };
}

/** The whole check in Action context, on the real filesystem and processes. */
export async function runWithPipeline(request: EngineRequest): Promise<ReportV1> {
  const started = systemClock.monotonic();
  const startedAt = new Date().toISOString();
  const analysis = analysisOf(request, nodeTreeFs);
  const scopeMs = Math.round(systemClock.monotonic() - started);
  const release: Array<() => void> = [];
  try {
    const outcome = await runCheck(
      analysis,
      {
        context: "action",
        noBail: false,
        noStrictBaseline: false,
        keepSandbox: false,
        isolateHome: null,
      },
      {
        fs: nodeTreeFs,
        proc: request.proc ?? spawnSyncPort,
        logger: request.logger,
        env: request.env,
        tmp: nodeTreeFs.realpath(tmpdir()) ?? tmpdir(),
        monotonic: () => systemClock.monotonic(),
        started,
        startedAt,
        warn: (text) => process.stderr.write(`wouldfail: warning: ${text}\n`),
        onInterrupt: (stop) => release.push(onSignal(stop)),
      },
      scopeMs,
    );
    if (outcome.kind === "interrupted") {
      throw new WouldfailError(
        "WF-E325",
        "the run was interrupted by a signal before it finished; nothing was measured",
      );
    }
    return outcome.report;
  } finally {
    for (const undo of release) {
      undo();
    }
  }
}

/** The engine this build ships. */
export const defaultEngine: ActionEngine = {
  scope: scopeWithGit,
  run: runWithPipeline,
  baseMode: (request) =>
    baseConfigMode(
      { cwd: request.cwd, baseSha: request.baseSha },
      {
        fs: request.fs,
        logger: request.logger,
        env: request.env,
        ...(request.proc === undefined ? {} : { proc: request.proc }),
      },
    ),
};

/**
 * The `run` command (02 §3.3): scope → tamper → plan → execute → report (`json` or `pretty`) →
 * exit. The check itself is `core/check.ts`, shared with the Action's analyze step; this file
 * picks the format and colour and prints. A signal stops the run through the execution
 * control; the caller exits 129/130/143.
 */

import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type CheckDeps,
  type CheckOptions,
  type CheckOutcome,
  checkScopeStop,
  runCheck,
} from "../core/check.ts";
import {
  advisoryOf,
  ERROR_CATALOGUE,
  type ErrorCode,
  formatDiagnostic,
  WouldfailError,
} from "../core/errors.ts";
import { systemClock } from "../core/fs-port.ts";
import type { Logger } from "../core/log.ts";
import { type ScopeAnalysis, spawnSyncPort } from "../core/pipeline.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { testFaultOf, throwFault } from "../core/test-faults.ts";
import { CAPS, escapeText } from "../render/escape.ts";
import {
  AGENT_BYTES,
  renderAgent,
  renderJson,
  renderMarkdown,
  renderPretty,
} from "../report/index.ts";
import type { RunOptions } from "./args.ts";
import type { CliIo } from "./io.ts";
import { createProgress, type ProgressDisplay } from "./progress.ts";
import { lastReportPath } from "./report-path.ts";

const FORMATS = ["pretty", "json", "markdown", "agent"] as const;
export type ReportFormat = (typeof FORMATS)[number];

export function reportFormat(options: RunOptions): ReportFormat {
  const format = options.flags["format"];
  const value = typeof format === "string" ? format : "pretty";
  if (!(FORMATS as readonly string[]).includes(value)) {
    throw new WouldfailError(
      "WF-E201",
      `--format ${value} is not available in this pre-release build`,
      "use `--format pretty`, `json`, `markdown` or `agent`",
    );
  }
  return value as ReportFormat;
}

/** NO_COLOR wins, then FORCE_COLOR, then whether stdout is a terminal (FR-122, no-color.org). */
export function useColor(io: CliIo, options: RunOptions): boolean {
  if (options.flags["no-color"] === true || (io.env["NO_COLOR"] ?? "") !== "") {
    return false;
  }
  const force = io.env["FORCE_COLOR"];
  if (force !== undefined && force !== "") {
    return force !== "0";
  }
  return io.isTTY === true && io.env["TERM"] !== "dumb";
}

function isErrorCode(code: string): code is ErrorCode {
  return code.startsWith("WF-E") && code in ERROR_CATALOGUE;
}

export interface RunDeps {
  readonly io: CliIo;
  readonly logger: Logger;
  readonly started: number;
  readonly startedAt: string;
}

function checkOptions(options: RunOptions, deps: RunDeps): CheckOptions {
  const noBail = options.flags["no-bail"] === true;
  if (noBail && options.context !== "cli") {
    deps.logger.advisory(advisoryOf("WF-W206", `--no-bail ignored in ${options.context} mode`));
  }
  return {
    context: options.context,
    noBail,
    noStrictBaseline: options.noStrictBaseline,
    keepSandbox: options.flags["keep-sandbox"] === true,
    isolateHome: options.flags["isolate-home"] === true ? true : null,
    python: typeof options.flags["python"] === "string" ? options.flags["python"] : null,
  };
}

function checkDeps(deps: RunDeps, progress: ProgressDisplay | null = null): CheckDeps {
  const { io } = deps;
  return {
    fs: io.fs,
    proc: io.proc ?? spawnSyncPort,
    logger: deps.logger,
    env: io.env,
    tmp: io.fs.realpath(tmpdir()) ?? tmpdir(),
    monotonic: () => systemClock.monotonic(),
    started: deps.started,
    startedAt: deps.startedAt,
    warn: (text) => io.stderr(`wouldfail: warning: ${text}\n`),
    ...(io.onInterrupt === undefined ? {} : { onInterrupt: io.onInterrupt }),
    ...(progress === null ? {} : { progress }),
    ...testFaultOf(io.env),
  };
}

/**
 * Review dx-m4: the counter line is cleared however the run ends: before the report, before a
 * failed run's error, and from the interrupt stack, since a signal exits before the run settles.
 */
export async function withProgress<T>(
  progress: ProgressDisplay | null,
  io: Pick<CliIo, "onInterrupt">,
  run: (progress: ProgressDisplay | null) => Promise<T>,
): Promise<T> {
  if (progress !== null) {
    io.onInterrupt?.(() => progress.finish());
  }
  try {
    return await run(progress);
  } finally {
    progress?.finish();
  }
}

/**
 * DX-7: the estimate and the counter go with the pretty report of a local run only; every other
 * format, the hook, the Action and `--quiet` print exactly what they did before.
 */
function progressFor(options: RunOptions, io: CliIo): ProgressDisplay | null {
  if (
    reportFormat(options) !== "pretty" ||
    options.context !== "cli" ||
    options.verbosity === "quiet"
  ) {
    return null;
  }
  const mode = options.flags["progress"];
  return createProgress({
    mode: mode === "plain" || mode === "off" ? mode : "auto",
    tty: io.stderrTTY === true,
    write: io.stderr,
  });
}

/**
 * Runs the whole check and prints the report; returns the exit code. Synchronous when scope
 * alone cannot measure (OQ-02: nothing is generated or run), a promise otherwise.
 */
export function runCommand(
  analysis: ScopeAnalysis,
  options: RunOptions,
  deps: RunDeps,
  scopeMs: number,
): number | Promise<number> {
  reportFormat(options);
  reportFile(options, deps.io);
  if (throwFault(deps.io.env)) {
    throw new Error("test fault: a forced internal error");
  }
  const check = checkOptions(options, deps);
  const stopped = checkScopeStop(analysis, check, checkDeps(deps), scopeMs);
  const gitDir = analysis.repo.gitDir;
  if (stopped !== null) {
    return print(stopped, options, deps, gitDir);
  }
  const progress = progressFor(options, deps.io);
  return withProgress(progress, deps.io, (p) =>
    runCheck(analysis, check, checkDeps(deps, p), scopeMs),
  ).then((outcome) => print(outcome, options, deps, gitDir));
}

/** Prints the report; every cause also goes to stderr in the FR-103 shape (Q19). */
function print(outcome: CheckOutcome, options: RunOptions, deps: RunDeps, gitDir: string): number {
  if (outcome.kind === "interrupted") {
    return 130;
  }
  const { report } = outcome;
  writeLastReport(gitDir, renderJson(report), deps.io);
  for (const cause of report.summary.error?.details ?? []) {
    const code: ErrorCode = isErrorCode(cause.code) ? cause.code : "WF-E401";
    deps.io.stderr(formatDiagnostic(code, cause.message, cause.hint));
  }
  deps.io.stdout(renderAs(reportFormat(options), report, options, deps.io));
  if (typeof options.flags["output"] === "string") {
    try {
      const file = reportFile(options, deps.io);
      if (file !== null) {
        writeReportFile(file, renderJson(report), deps.io);
      }
    } catch (error: unknown) {
      const e =
        error instanceof WouldfailError
          ? error
          : new WouldfailError(
              "WF-E201",
              `--output: cannot write (${error instanceof Error && "code" in error ? String(error.code) : "write failed"})`,
              OUTPUT_HINT,
            );
      deps.io.stderr(formatDiagnostic(e.code, e.message, e.hint));
      return Math.max(outcome.exitCode, 2);
    }
  }
  return outcome.exitCode;
}

/**
 * FR-54, R13, TC-REP-015: every run also writes the JSON report to
 * `<git-dir>/wouldfail/last-report.json` (what `wouldfail report-path` prints), outside the
 * working tree, the directory 0700 and the file 0600 as the hook keeps them. Best effort: a
 * directory that is a link or not a directory, or a failed write, is a warning on stderr and never
 * changes the exit code. The hook serves a cached allow only while this file still hashes to what
 * it recorded, so a CLI run overwriting it only makes the next Stop measure again.
 */
function writeLastReport(gitDir: string, text: string, io: CliIo): void {
  const path = lastReportPath(gitDir);
  const dir = dirname(path);
  try {
    if (io.fs.lstat(dir) === null) {
      io.fs.mkdirp(dir);
    }
    if (io.fs.lstat(dir)?.kind !== "dir") {
      throw new Error("not a directory");
    }
    io.fs.chmod(dir, 0o700);
    if (io.fs.lstat(path)?.kind === "symlink") {
      throw new Error("a symbolic link");
    }
    const temp = join(dir, `.last-report.${randomBytes(8).toString("hex")}.tmp`);
    try {
      io.fs.writeFile(temp, text);
      io.fs.chmod(temp, 0o600);
      io.fs.rename(temp, path);
    } catch (error: unknown) {
      io.fs.remove(temp);
      throw error;
    }
  } catch {
    io.stderr(
      "wouldfail: warning: could not write the local report (<git-dir>/wouldfail/last-report.json); the run's result is unchanged\n",
    );
  }
}

/**
 * Review dm2: the report never goes through a link. The target is refused when it is a symbolic
 * link, and the bytes go to a fresh, randomly named file in the same directory that is then
 * renamed over the target: a rename replaces whatever sits at the path, it never follows it.
 */
function writeReportFile(file: { path: string; shown: string }, text: string, io: CliIo): void {
  refuseLink(file, io);
  const temp = join(dirname(file.path), `.wouldfail-report-${randomBytes(12).toString("hex")}.tmp`);
  try {
    io.fs.writeFile(temp, text);
    refuseLink(file, io);
    io.fs.rename(temp, file.path);
  } catch (error: unknown) {
    io.fs.remove(temp);
    throw error;
  }
}

function refuseLink(file: { path: string; shown: string }, io: CliIo): void {
  if (io.fs.lstat(file.path)?.kind === "symlink") {
    throw new WouldfailError(
      "WF-E201",
      `--output: ${file.shown} is a symbolic link; wouldfail does not write through links`,
      "remove the link or pass a different path",
    );
  }
}

const OUTPUT_HINT = "pass a file path in an existing directory you can write to";

/**
 * FR-54 / TC-REP-014: `--output <path>` also writes the JSON report (schema v1) there, whatever
 * the stdout format. The path is taken relative to the working directory; its directory must
 * exist, which is checked before the run so a typo fails in a second, not after it. Messages show
 * the path as given, escaped, never resolved (R13).
 */
function reportFile(options: RunOptions, io: CliIo): { path: string; shown: string } | null {
  const value = options.flags["output"];
  if (typeof value !== "string") {
    return null;
  }
  const shown = escapeText(value, "terminal", CAPS.path);
  const path = resolve(io.cwd, value);
  const dir = io.fs.realpath(dirname(path));
  const target = io.fs.lstat(path);
  if (value === "" || dir === null || io.fs.lstat(dir)?.kind !== "dir" || target?.kind === "dir") {
    throw new WouldfailError(
      "WF-E201",
      `--output: ${value === "" ? "the path is empty" : `cannot write ${shown}`}`,
      OUTPUT_HINT,
    );
  }
  refuseLink({ path, shown }, io);
  return { path, shown };
}

/**
 * The chosen reporter (FR-50..53). Markdown links to the head SHA in Action context (FR-107);
 * pretty fits `COLUMNS` (FR-104); `--agent-minimal` drops repository text (SEC-55).
 */
const SHA = /^[0-9a-f]{40}$/;
const MAX_EVENT_BYTES = 25 * 1024 * 1024;

/**
 * The commit `--format markdown` links to in Action context (FR-107, review m5). On a pull request
 * the checkout may be the merge commit, so the PR head comes from the runner's event payload, which
 * the PR cannot write; with no readable head SHA there are no links at all. Other events link to the
 * checked-out commit. This is still not the Action's comment: that one also limits paths to the
 * PR's files (SEC-08) and passes the changed files for the banner.
 */
export function linkSha(report: ReportV1, io: CliIo): string | null {
  const event = io.env["GITHUB_EVENT_NAME"] ?? "";
  if (event !== "pull_request" && event !== "pull_request_target") {
    return SHA.test(report.run.range.head) ? report.run.range.head : null;
  }
  const path = io.env["GITHUB_EVENT_PATH"] ?? "";
  const stat = path === "" ? null : io.fs.lstat(path);
  const bytes = stat?.kind === "file" && stat.size <= MAX_EVENT_BYTES ? io.fs.readFile(path) : null;
  try {
    const payload = JSON.parse(bytes?.toString("utf8") ?? "null") as {
      pull_request?: { head?: { sha?: unknown } };
    } | null;
    const head = payload?.pull_request?.head?.sha;
    return typeof head === "string" && SHA.test(head) ? head : null;
  } catch {
    return null;
  }
}

export function renderAs(
  format: ReportFormat,
  report: ReportV1,
  options: RunOptions,
  io: CliIo,
): string {
  switch (format) {
    case "json":
      return renderJson(report);
    case "markdown": {
      const server = io.env["GITHUB_SERVER_URL"];
      const repo = io.env["GITHUB_REPOSITORY"];
      const sha = options.context === "action" ? linkSha(report, io) : null;
      const links =
        sha !== null && server !== undefined && repo !== undefined ? { server, repo, sha } : null;
      return renderMarkdown(report, { links });
    }
    case "agent":
      return renderAgent(report, {
        minimal: options.flags["agent-minimal"] === true,
        maxBytes: AGENT_BYTES,
      });
    case "pretty": {
      const columns = Number(io.env["COLUMNS"] ?? "");
      const width = Number.isInteger(columns) && columns > 0 ? columns : undefined;
      return renderPretty(report, {
        color: useColor(io, options),
        ...(width === undefined ? {} : { width }),
      });
    }
  }
}

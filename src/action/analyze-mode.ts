/**
 * `mode: precheck` and `mode: analyze`: the two steps of the read-only job (ADR-09, 02 §2.13,
 * R2, R23, R-PM3, R-PM4, R-PM9, M-18, M-20, FR-60..66).
 *
 * Both refuse every event but `pull_request` and `push` (SEC-05), take no token (SEC-02), resolve
 * git from a fixed system path (R-PM3, in git/exec.ts), and read policy from the base ref.
 * - precheck runs before any install step. It starts git, and for a change that touches Python a
 *   system `python3` from the trusted directories (`-I -S`, the tamper helper; PR5-9, PS-18); no
 *   other process. It fails the job on any tamper `error` known before install time: the whole
 *   static tamper engine, scope T08 and `T08.install` included. With no trusted Python 3.10+, the
 *   Python rules wait for analyze, after the install step; the summary says so (PS-19).
 * - analyze prints `::stop-commands::<token>` first (N-PM-36), learns the base policy, applies
 *   only the inputs that tighten it (R-PM9), runs the engine, writes results.json, then resumes
 *   commands for its own annotations, writes the summary and outputs, and applies the gate.
 * On `push`, a zero or unreachable `before` is `WF-W203`: nothing is measured, the job stays
 * green, and the badge gets no entry (M-20, N-W20).
 */
import { tightenOnly } from "../config/tighten.ts";
import {
  advisoryOf,
  formatAdvisory,
  formatError,
  toWouldfailError,
  WouldfailError,
} from "../core/errors.ts";
import { systemClock } from "../core/fs-port.ts";
import { createLogger } from "../core/log.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { cap, sanitize } from "../render/escape.ts";
import { codeSpan } from "../render/escape-markdown.ts";
import { annotationsFor } from "./annotations.ts";
import { type WorkflowLog, writeOutputs, writeSummary } from "./commands.ts";
import { renderReport } from "./comment.ts";
import type { EngineRequest, ScopeOutcome } from "./engine.ts";
import { type ActionEvent, readEvent, requireEvent, ZERO_SHA } from "./event.ts";
import { INTERNAL_FAIL_CLOSED, outputsOf } from "./gate.ts";
import { withInputFinding, workflowPath } from "./input-finding.ts";
import type { Inputs } from "./inputs.ts";
import type { ActionIo, StepSignal } from "./io.ts";
import {
  classOf,
  interruptedError,
  precheckReport,
  type ResultsStep,
  SIGNAL_EXIT,
} from "./results-file.ts";
import { type Outcome, settle } from "./settle.ts";

const ALLOWED_EVENTS = ["pull_request", "push"] as const;
/** On push, these mean `before` is not in the checked-out history (force-push, new branch). */
const UNREACHABLE_BEFORE = new Set(["WF-E302", "WF-E311", "WF-E316"]);

/** The working directory, which must stay inside the workspace. */
export function workingDirectory(io: ActionIo, input: string): string {
  const workspace = (io.env["GITHUB_WORKSPACE"] ?? "").replace(/\/+$/, "");
  if (!workspace.startsWith("/")) {
    throw new WouldfailError("WF-E401", "internal error: GITHUB_WORKSPACE is not set");
  }
  const parts = input.split("/").filter((part) => part !== "" && part !== ".");
  const candidate = [workspace, ...parts].join("/");
  const real = io.fs.realpath(candidate);
  const realWorkspace = io.fs.realpath(workspace) ?? workspace;
  if (
    input.startsWith("/") ||
    input.split("/").includes("..") ||
    real === null ||
    !(real === realWorkspace || real.startsWith(`${realWorkspace}/`))
  ) {
    throw new WouldfailError(
      "WF-E201",
      `input working-directory ${JSON.stringify(input.slice(0, 200))} must be a directory inside the workspace`,
      "set `working-directory` to a relative path such as `packages/api`",
    );
  }
  return real;
}

interface Range {
  readonly baseSha: string;
  readonly headSha: string;
}

function rangeOf(event: ActionEvent): Range | null {
  if (event.pr !== null) {
    return { baseSha: event.pr.baseSha, headSha: event.pr.headSha };
  }
  const push = event.push;
  return push === null || push.before === ZERO_SHA
    ? null
    : { baseSha: push.before, headSha: push.after };
}

function skipPush(io: ActionIo, log: WorkflowLog, why: string): number {
  const advisory = advisoryOf("WF-W203", `badge history push skipped: ${why}`);
  io.stderr(formatAdvisory(advisory));
  log.notice(`WF-W203: ${advisory.message}`);
  writeSummary(
    io.env,
    io.fs,
    `### wouldfail: nothing measured ⚪\n\nWF-W203: ${advisory.message}. The next push records history.\n`,
  );
  writeOutputs(io.env, io.fs, io.randomBytes, [
    ["verdict", ""],
    ["report-path", ""],
  ]);
  return 0;
}

function request(
  io: ActionIo,
  inputs: Inputs,
  range: Range,
  flags: EngineRequest["flags"],
): EngineRequest {
  return {
    cwd: workingDirectory(io, inputs.workingDirectory),
    baseSha: range.baseSha,
    headSha: range.headSha,
    flags,
    env: io.env,
    fs: io.fs,
    logger: createLogger({
      verbosity: "normal",
      format: "text",
      write: io.stderr,
      clock: systemClock,
    }),
    ...(io.proc === undefined ? {} : { proc: io.proc }),
  };
}

function refuseToken(inputs: Inputs, log: WorkflowLog, mode: string): void {
  if (inputs.token !== null) {
    log.warning(`github-token is never used in ${mode} mode (SEC-02); remove it from this step`);
  }
}

/** Scope with git only; on push an unreachable `before` becomes null (WF-W203). */
async function scope(
  io: ActionIo,
  event: ActionEvent,
  req: EngineRequest,
): Promise<ScopeOutcome | null> {
  try {
    return await io.engine.scope(req);
  } catch (error: unknown) {
    if (
      event.push !== null &&
      error instanceof WouldfailError &&
      UNREACHABLE_BEFORE.has(error.code)
    ) {
      return null;
    }
    throw error;
  }
}

/** Facts the error report needs, from the trusted event. */
function learnRange(step: ResultsStep, event: ActionEvent, range: Range | null): void {
  step.facts.headSha = event.pr?.headSha ?? event.push?.after ?? null;
  step.facts.baseSha = range?.baseSha ?? null;
}

/** A signal that reached the step: error results and the signal's exit code, in every mode. */
function interrupted(
  step: ResultsStep,
  log: WorkflowLog,
  io: ActionIo,
  signal: StepSignal | null = step.signal,
): number | null {
  if (signal === null) {
    return null;
  }
  const error = interruptedError(signal);
  step.fail(error);
  log.resume();
  io.stderr(formatError(error));
  log.warning(`${error.code}: ${error.message}`, "wouldfail: not measured");
  writeSummary(io.env, io.fs, errorSummary(error));
  return SIGNAL_EXIT[signal];
}

export async function precheckMode(
  io: ActionIo,
  inputs: Inputs,
  log: WorkflowLog,
  step: ResultsStep,
): Promise<number> {
  requireEvent(io.env, "precheck", ALLOWED_EVENTS);
  refuseToken(inputs, log, "precheck");
  const event = readEvent(io.env, io.fs);
  const range = rangeOf(event);
  learnRange(step, event, range);
  if (range === null) {
    return skipPush(io, log, "`before` is all zeros (a new branch)");
  }
  const outcome = await scope(io, event, request(io, inputs, range, new Map()));
  if (outcome === null) {
    return skipPush(io, log, "`before` is not in the checked-out history (force-push)");
  }
  const stopped = interrupted(step, log, io);
  if (stopped !== null) {
    return stopped;
  }
  for (const note of outcome.notes) {
    log.notice(`wouldfail precheck: ${note}`);
  }
  const errors = outcome.findings.filter((f) => f.severity === "error");
  for (const finding of errors.slice(0, 10)) {
    log.annotate({
      level: "error",
      file: finding.file,
      line: Math.max(1, finding.line),
      title: `wouldfail: ${finding.rule} (precheck)`,
      message: finding.message,
    });
  }
  if (errors.length === 0) {
    log.info("wouldfail precheck: no tamper error in install-time or CI surfaces");
    // PS-19: a reader of the summary alone must see what precheck could not check.
    if (outcome.notes.length > 0) {
      writeSummary(
        io.env,
        io.fs,
        ["### wouldfail precheck: notes", "", ...outcome.notes.map((n) => `- ${n}`)].join("\n"),
      );
    }
    return 0;
  }
  // m5: the findings that stop the job reach the PR comment through results.json.
  step.write(precheckReport(outcome, step.started));
  const rows = errors.map(
    (f) =>
      `| ${codeSpan(f.rule, { max: 24, table: true })} | ${codeSpan(f.file, { max: 200, table: true })} | ${codeSpan(f.message, { max: 300, table: true })} |`,
  );
  writeSummary(
    io.env,
    io.fs,
    [
      `### wouldfail precheck: FAIL 🔴 · ${errors.length} tamper error(s) before install`,
      "",
      "These run before any install step, so they are checked before any code from this PR runs (R-PM3).",
      "",
      "| Rule | File | What |",
      "|---|---|---|",
      ...rows,
    ].join("\n"),
  );
  return 1;
}

function errorSummary(error: WouldfailError): string {
  return [
    `### wouldfail: NOT MEASURED ⚪ · ${error.code} (${error.errorClass})`,
    "",
    `**Could not measure this change:** ${codeSpan(error.message, { max: 500 })}`,
    `**Fix:** ${codeSpan(error.hint, { max: 500 })}`,
    "",
  ].join("\n");
}

export async function analyzeMode(
  io: ActionIo,
  inputs: Inputs,
  log: WorkflowLog,
  step: ResultsStep,
): Promise<number> {
  requireEvent(io.env, "analyze", ALLOWED_EVENTS);
  refuseToken(inputs, log, "analyze");
  const event = readEvent(io.env, io.fs);
  const range = rangeOf(event);
  learnRange(step, event, range);
  if (range === null) {
    log.resume();
    return skipPush(io, log, "`before` is all zeros (a new branch)");
  }
  // P7-16: until the base-ref policy is read, the mode is unknown, never observe.
  let mode: "gate" | "observe" | null = inputs.policy.get("mode") === "gate" ? "gate" : null;
  let failOn: "fail" | "warn" = "fail";
  let report: ReportV1 | null = null;
  let failure: WouldfailError | null = null;
  let changed = new Map<string, readonly number[]>();
  // A bad working-directory is a malformed input: exit 2 in every mode, like the others.
  const base = request(io, inputs, range, new Map());
  try {
    const outcome = await scope(io, event, base);
    if (outcome === null) {
      log.resume();
      return skipPush(io, log, "`before` is not in the checked-out history (force-push)");
    }
    changed = new Map(outcome.analysis.scope.files.map((f) => [f.path, f.lines]));
    const { accepted, loosened } = tightenOnly(outcome.analysis.config.values, inputs.policy);
    for (const item of loosened) {
      const name = inputs.inputFor.get(item.path) ?? item.path;
      const advisory = advisoryOf(
        "WF-W206",
        `input ${name} ignored in action mode: it would loosen the base-ref policy`,
      );
      io.stderr(formatAdvisory(advisory));
      log.notice(`WF-W206: ${advisory.message}`);
    }
    const effective = (key: string) => accepted.get(key) ?? outcome.analysis.config.values.get(key);
    mode = effective("mode") === "gate" ? "gate" : "observe";
    failOn = effective("failOn") === "warn" ? "warn" : "fail";
    step.facts.mode = mode;
    step.facts.failOn = failOn;
    if (step.signal === null) {
      const ran = await io.engine.run({ ...base, flags: accepted });
      report = withInputFinding(
        ran,
        loosened,
        inputs.inputFor,
        workflowPath(io.env["GITHUB_WORKFLOW_REF"]),
      );
    }
  } catch (error: unknown) {
    failure = toWouldfailError(error);
  }
  // A signal the engine saw but no trap recorded (a test io without one) is still an interrupt.
  const signal = step.signal ?? (failure?.code === "WF-E325" ? ("SIGTERM" as const) : null);
  const stopped = interrupted(step, log, io, signal);
  if (stopped !== null) {
    return stopped;
  }
  if (failure !== null && mode === null) {
    mode = baseMode(io, base);
    step.facts.mode = mode ?? "gate";
  }
  return finishAnalyze(io, inputs, log, event, { report, failure, mode, failOn, changed }, step);
}

/** The base ref's `mode` when scope failed before the validated policy was known (P7-16). */
function baseMode(io: ActionIo, req: EngineRequest): "gate" | "observe" | null {
  return io.engine.baseMode === undefined ? null : io.engine.baseMode(req);
}

/** Log text from the run: one line, no control character, capped (it is PR-controlled). */
const logText = (text: string) => cap(sanitize(text, "workflow-command"), 2000);

/**
 * The details the comment points to (owner ruling on N-B6-1/4-ACT): every cause's full message,
 * with the failing test IDs and the "first failure" line, in a collapsed group. Each line is
 * flattened and sanitised, and `plainLogLine` neutralises `::` and `##[`, so a test name cannot
 * issue a runner command. Messages are redacted where the run captured them.
 */
function logCauses(log: WorkflowLog, report: ReportV1): void {
  const error = report.summary.error;
  if (error === null) {
    return;
  }
  const lines: string[] = [];
  for (const d of error.details) {
    lines.push(`${d.code} (${d.class}): ${logText(d.message)}`);
    for (const id of d.failingTests) {
      lines.push(`  failing test: ${logText(id)}`);
    }
    if (d.failingTestCount > d.failingTests.length) {
      lines.push(`  and ${d.failingTestCount - d.failingTests.length} more failing tests`);
    }
  }
  log.group("wouldfail: why this run was not measured", lines.join("\n"));
}

function summarize(
  io: ActionIo,
  event: ActionEvent,
  report: ReportV1 | null,
  error: WouldfailError,
): void {
  writeSummary(
    io.env,
    io.fs,
    report === null
      ? errorSummary(error)
      : renderReport(
          report,
          {
            serverUrl: event.serverUrl,
            owner: event.owner,
            repo: event.repo,
            headSha: event.pr?.headSha ?? event.push?.after ?? "",
            analyze: "success",
            stale: false,
            changedFiles: null,
            dropped: 0,
          },
          false,
        ),
  );
}

function finishAnalyze(
  io: ActionIo,
  inputs: Inputs,
  log: WorkflowLog,
  event: ActionEvent,
  out: Outcome,
  step: ResultsStep,
): number {
  const settled = settle(out, inputs.failOnError);
  const { report, error, decision } = settled;
  if (report === null) {
    step.fail(error);
  } else {
    step.write(report);
  }
  // No child runs any more: wouldfail's own commands are honoured from here on.
  log.resume();
  if (out.failure !== null) {
    io.stderr(formatError(error));
    log.warning(`${error.code}: ${error.message}`, "wouldfail: not measured");
  }
  if (report !== null) {
    logCauses(log, report);
  }
  if (settled.closedOnBug) {
    log.warning(INTERNAL_FAIL_CLOSED, "wouldfail: internal error, gate failed closed");
  }
  if (report !== null && inputs.annotations) {
    for (const annotation of annotationsFor(report, out.changed)) {
      log.annotate(annotation);
    }
  }
  if (event.pr?.fork === true) {
    log.notice(
      "this pull request comes from a fork, so there is no PR comment; the job summary and annotations carry the result (FR-64)",
    );
  }
  summarize(io, event, report, error);
  const errorClass = out.failure === null ? null : classOf(out.failure);
  writeOutputs(
    io.env,
    io.fs,
    io.randomBytes,
    outputsOf(report, errorClass === null ? null : { errorClass }),
  );
  if (decision === null) {
    log.info(
      `wouldfail: ${error.code} before the gate mode was known, and the base-ref mode could not be read: failing closed`,
    );
    return error.exitCode;
  }
  log.info(`wouldfail: ${decision.reason}`);
  if (!decision.fail) {
    return 0;
  }
  // A thrown error (no report) fails with its own code, like a malformed input (P7-16).
  return report === null ? error.exitCode : 1;
}

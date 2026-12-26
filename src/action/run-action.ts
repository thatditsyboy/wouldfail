/**
 * Action entry logic (ADR-09): parse inputs, dispatch the mode, print FR-103 diagnostics, return
 * the step's exit code. Never calls process.exit (only main.ts may, 02 §5.2).
 *
 * In analyze, `::stop-commands::` is printed before anything else, inputs included (N-PM-36).
 * Undeclared inputs are reported and ignored: no input can allow a privileged trigger (OQ-10).
 */
import { formatError, toWouldfailError, WouldfailError } from "../core/errors.ts";
import { analyzeMode, precheckMode } from "./analyze-mode.ts";
import { badgeMode } from "./badge-mode.ts";
import { WorkflowLog } from "./commands.ts";
import { type Inputs, parseInputs } from "./inputs.ts";
import type { ActionIo } from "./io.ts";
import { reportMode } from "./report-mode.ts";
import { interruptedError, ResultsStep, SIGNAL_EXIT } from "./results-file.ts";

async function dispatch(
  io: ActionIo,
  inputs: Inputs,
  log: WorkflowLog,
  step: ResultsStep | null,
): Promise<number> {
  switch (inputs.mode) {
    case "precheck":
      return precheckMode(io, inputs, log, step ?? new ResultsStep(io));
    case "analyze":
      return analyzeMode(io, inputs, log, step ?? new ResultsStep(io));
    case "report":
      return reportMode(io, inputs, log);
    case "badge":
      return badgeMode(io, inputs, log);
  }
}

/** Runs one Action step and returns its exit code (0 success, 1 gate failure, 2-4 errors). */
export async function runAction(io: ActionIo): Promise<number> {
  const log = new WorkflowLog(io.stdout, io.randomBytes);
  const mode = io.env["INPUT_MODE"]?.trim();
  if (mode === "analyze") {
    log.stopCommands();
  }
  let step: ResultsStep | null = null;
  try {
    // P7-15: before anything else, precheck and analyze move earlier results aside and trap
    // signals and crashes, so every way the step ends leaves results of its own.
    step = mode === "analyze" || mode === "precheck" ? new ResultsStep(io) : null;
    const inputs = parseInputs(io.env);
    for (const name of inputs.unknown) {
      log.warning(
        `unknown input ${JSON.stringify(name.slice(0, 60))} was ignored; action.yml lists every input (no input can allow a privileged trigger)`,
      );
    }
    return await dispatch(io, inputs, log, step);
  } catch (error: unknown) {
    const signal = step?.signal ?? null;
    const wrapped = signal === null ? toWouldfailError(error) : interruptedError(signal);
    try {
      step?.fail(wrapped);
    } catch (writing: unknown) {
      io.stderr(`wouldfail: could not write error results: ${String(writing)}\n`);
    }
    log.resume();
    io.stderr(formatError(wrapped));
    log.warning(`${wrapped.code}: ${wrapped.message}`, "wouldfail");
    if (!(error instanceof WouldfailError) && error instanceof Error && error.stack !== undefined) {
      io.stderr(`${error.stack}\n`);
    }
    return signal === null ? wrapped.exitCode : SIGNAL_EXIT[signal];
  } finally {
    step?.close();
  }
}

// Action bundle entry (build/action/index.mjs, released as dist/index.mjs; ADR-09). Everything the
// Action runs is in this one file, loaded before the first child process starts (W-38).
import { randomBytes } from "node:crypto";
import { WouldfailError } from "../core/errors.ts";
import { nodeFs, systemClock } from "../core/fs-port.ts";
import { debuggerFlag, ignoreSigusr1 } from "../core/no-debugger.ts";
import { spawnSyncPort } from "../core/pipeline.ts";
import { workflowCommand } from "../render/escape-workflow.ts";
import { defaultEngine } from "./engine.ts";
import type { ActionIo, StepSignal, StepTrap } from "./io.ts";
import { ResultsStep } from "./results-file.ts";
import { runAction } from "./run-action.ts";

// P8-W7: no debugger entry. The Action is started by the runner, not through bin/wouldfail.cjs.
ignoreSigusr1();

const SIGNALS: readonly StepSignal[] = ["SIGTERM", "SIGINT", "SIGHUP"];

/** P7-15: a signal or a crash in precheck or analyze ends in error results, never in silence. */
const trap: StepTrap = {
  install({ onSignal, onFatal }) {
    const handlers = SIGNALS.map((signal) => [signal, () => onSignal(signal)] as const);
    for (const [signal, handler] of handlers) {
      process.on(signal, handler);
    }
    const fatal = (error: unknown) => {
      process.exit(onFatal(error));
    };
    process.on("uncaughtException", fatal);
    process.on("unhandledRejection", fatal);
    return () => {
      for (const [signal, handler] of handlers) {
        process.off(signal, handler);
      }
      process.off("uncaughtException", fatal);
      process.off("unhandledRejection", fatal);
    };
  },
};

const io: ActionIo = {
  env: process.env,
  fs: nodeFs,
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
  clock: systemClock,
  randomBytes: (size) => randomBytes(size),
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  engine: defaultEngine,
  proc: spawnSyncPort,
  trap,
};

const flag = debuggerFlag();
if (flag !== null) {
  const message = `the Node debugger is enabled for wouldfail (${flag}); remove --inspect and --debug flags from NODE_OPTIONS`;
  // P7-15: even this exit leaves error results, never an earlier step's file.
  const mode = process.env["INPUT_MODE"]?.trim();
  if (mode === "analyze" || mode === "precheck") {
    new ResultsStep(io).fail(new WouldfailError("WF-E324", message));
  }
  process.stderr.write(`${workflowCommand("error", {}, `wouldfail: error WF-E324: ${message}`)}\n`);
  process.exit(3);
}

process.exitCode = await runAction(io);

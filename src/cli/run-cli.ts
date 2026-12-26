import { tmpdir } from "node:os";
import { relative } from "node:path";
import { flagLayer } from "../config/flags.ts";
import {
  prepareInterruptibly,
  pythonDeps,
  pythonTamperReadiness,
  withDefaultSignals,
} from "../core/check.ts";
import { ISSUE_URL, toWouldfailError, WouldfailError } from "../core/errors.ts";
import { systemClock } from "../core/fs-port.ts";
import { INSTALLED_FILE, installedNotices, parseInstalled } from "../core/installed.ts";
import { createLogger, type Logger } from "../core/log.ts";
import {
  analyzeScope,
  type ChangePlan,
  type DoctorRunner,
  doctorRunners,
  loadGenerators,
  planChange,
  prepareDemoRepo,
  repoGitDir,
  repoPaths,
  type ScopeAnalysis,
  spawnSyncPort,
} from "../core/pipeline.ts";
import type { ProcPort } from "../core/ports.ts";
import { VERSION } from "../core/version.ts";
import { type CliCommand, parseCliArgs, type RunOptions } from "./args.ts";
import { copyTree, findExampleDir, runDemo } from "./demo.ts";
import { renderDoctor } from "./doctor.ts";
import {
  type IssueRepo,
  runDoctor,
  runDoctorIssue,
  staleEquivalentNotice,
} from "./doctor-command.ts";
import { helpText } from "./help.ts";
import { buildPin } from "./init/github.ts";
import { runInit } from "./init/run-init.ts";
import type { CliIo } from "./io.ts";
import { dryRunJson, dryRunText, mutantLines } from "./mutants.ts";
import { renderReportPath } from "./report-path.ts";
import { reportFormat, runCommand } from "./run.ts";
import { schemaText } from "./schema.ts";

/** Stands in when no process port is wired: every child "fails to start". */
const NO_PROC: ProcPort = {
  run: () => ({
    status: null,
    signal: null,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    spawnError: "no process port",
    durationMs: 0,
  }),
};

/**
 * The hook runs from its own bundle (bin/wouldfail.cjs imports dist/hook.mjs for any argv with
 * the token `hook`, PLAN §3.6.3). This entry only answers when the CLI bundle is run directly.
 */
const HOOK_NOTICE =
  "wouldfail: run the hook through the installed wouldfail binary (node_modules/.bin/wouldfail hook <harness>); the stop was allowed.";

function readForced(path: string | null, io: CliIo): string[] {
  if (path === null) {
    return [];
  }
  const bytes = io.fs.readFile(path.startsWith("/") ? path : `${io.cwd}/${path}`);
  if (bytes === null) {
    // No absolute path in any output (R13, review m2): show it relative to the cwd.
    const shown = path.startsWith("/") ? relative(io.cwd, path) || "." : path;
    throw new WouldfailError("WF-E201", `--include-fingerprints: cannot read ${shown}`);
  }
  return bytes
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => FINGERPRINT.test(line));
}

const FINGERPRINT =
  /^[^#\s]+#(boundary|equality|logical|boolean|arithmetic|return|negate|delete|constant)#[0-9a-f]{8}$/;

/**
 * P2-W3: a changed source file that cannot be parsed is cannot-measure (WF-E322), never a
 * silent skip. `doctor --mutants` still prints the file and the parser's message.
 */
function refuseUnparsed(change: ChangePlan): void {
  const first = change.parseErrors[0];
  if (first !== undefined) {
    const others = change.parseErrors.length - 1;
    throw new WouldfailError(
      "WF-E322",
      `${first.path} could not be parsed: ${first.message}${others > 0 ? ` (and ${others} more file(s))` : ""}`,
    );
  }
}

/** R-WD1 / R-WD6: a change the run cannot measure is an error, never a pass or a plan. */
function refuseUnmeasurable(analysis: ScopeAnalysis): void {
  const cap = analysis.scope.capExceeded;
  if (cap !== null) {
    throw new WouldfailError(
      "WF-E318",
      `${cap.sourceFiles} changed source files exceed the ${cap.limit}-file cap; ${cap.sourceFiles - cap.limit} would go unchecked`,
    );
  }
  const first = analysis.scope.unmeasurable[0];
  if (first !== undefined) {
    const others = analysis.scope.unmeasurable.length - 1;
    const more = others > 0 ? ` (and ${others} more file(s))` : "";
    throw new WouldfailError(
      first.code,
      first.code === "WF-E320"
        ? `the change grew ${first.path} past 1 MiB${more}`
        : `the change made ${first.path} unreadable as text${more}`,
    );
  }
}

async function plan(analysis: ScopeAnalysis, options: RunOptions, io: CliIo, logger: Logger) {
  const forced = readForced(stringFlag(options, "include-fingerprints"), io);
  const py = await import("../core/python.ts");
  const front = py.needsPython(analysis)
    ? py.openPython(analysis, {
        ...pythonDeps(
          { context: options.context, python: stringFlag(options, "python") },
          {
            fs: io.fs,
            proc: io.proc ?? spawnSyncPort,
            env: io.env,
            tmp: io.fs.realpath(tmpdir()) ?? tmpdir(),
            logger,
          },
        ),
        // P4-E5 (PLAN §3.6.23): generation only, so no pytest floor.
        requirePytest: false,
      })
    : null;
  let change: ChangePlan;
  try {
    // P4-F3: the helper's long work runs before the synchronous planner and stops on a signal.
    const onInterrupt = io.onInterrupt;
    const ready =
      front === null ||
      (await prepareInterruptibly(
        analysis,
        front,
        onInterrupt === undefined ? {} : { onInterrupt },
      ));
    if (!ready) {
      return null;
    }
    const generators = await loadGenerators(analysis, front?.generator ?? null);
    const planned = () => planChange(analysis, generators, { forced });
    change = front === null || onInterrupt === undefined ? planned() : withDefaultSignals(planned);
  } finally {
    front?.close();
  }
  logger.event("mutate.planned", {
    seed: change.plan.seed,
    candidates: change.plan.candidates,
    selected: change.plan.dispatch.length,
    reported: change.plan.mutants.length,
    unmutated: change.files.filter((f) => f.reason !== null).length,
  });
  return change;
}

/**
 * `doctor`'s runners, with Python resolved by the run's own detection and probe (TC-SCP-022,
 * -026, -048): the interpreter a run would pick (path as messages show it, version, pytest), or
 * the error a run would stop on. A WF-E323 refusal is decided before anything is executed.
 */
async function doctorRunnersOf(
  analysis: ScopeAnalysis,
  options: RunOptions,
  io: CliIo,
  logger: Logger,
): Promise<DoctorRunner[]> {
  const runners = doctorRunners(analysis, io.fs);
  if (!runners.some((r) => r.kind === "pytest")) {
    return runners;
  }
  const py = await import("../core/python.ts");
  const deps = pythonDeps(
    { context: options.context, python: stringFlag(options, "python") },
    {
      fs: io.fs,
      proc: io.proc ?? spawnSyncPort,
      env: io.env,
      tmp: io.fs.realpath(tmpdir()) ?? tmpdir(),
      logger,
    },
  );
  const resolved = py.doctorPython(analysis, deps);
  return runners.map((r) => (r.kind === "pytest" ? { kind: "pytest", ...resolved } : r));
}

async function doctorWithMutants(
  analysis: ScopeAnalysis,
  options: RunOptions,
  io: CliIo,
  logger: Logger,
): Promise<number> {
  const change = await plan(analysis, options, io, logger);
  if (change === null) {
    return 130;
  }
  io.stdout(
    `${renderDoctor(analysis, await doctorRunnersOf(analysis, options, io, logger))}\n${mutantLines(change).join("\n")}\n`,
  );
  // WF-W205 (TC-ERR-001d): `equivalent` entries that match no mutant of this change.
  const stale = staleEquivalentNotice(change.plan.staleEquivalents);
  if (stale !== "") {
    io.stderr(stale);
  }
  return 0;
}

async function dryRun(
  analysis: ScopeAnalysis,
  options: RunOptions,
  io: CliIo,
  logger: Logger,
): Promise<number> {
  const format = stringFlag(options, "format") ?? "pretty";
  if (format !== "pretty" && format !== "json") {
    throw new WouldfailError(
      "WF-E201",
      `--dry-run supports --format pretty or json in this pre-release build (got ${format})`,
      "use `--format json` or `--format pretty`",
    );
  }
  const change = await plan(analysis, options, io, logger);
  if (change === null) {
    return 130;
  }
  refuseUnparsed(change);
  io.stdout(
    format === "json"
      ? dryRunJson(analysis, change, options.context)
      : dryRunText(analysis, change),
  );
  return 0;
}

/** The repository for `doctor --issue`, or null when there is none to find (review m2). */
function issueRepo(io: CliIo, logger: Logger): IssueRepo | null {
  try {
    return repoPaths(io.cwd, { fs: io.fs, logger, env: io.env });
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      return null;
    }
    throw error;
  }
}

/**
 * R28 / TC-XPL-007: Windows is refused before anything runs (the sandbox, process-group kills
 * and the reaper are POSIX), unless the user opts in with `--unsupported-platform`.
 */
function refusePlatform(options: RunOptions, io: CliIo): void {
  const platform = io.platform ?? process.platform;
  if (platform === "win32" && options.flags["unsupported-platform"] !== true) {
    throw new WouldfailError(
      "WF-E315",
      "unsupported platform: wouldfail cannot run tests safely on Windows",
    );
  }
}

function runScope(
  command: CliCommand & { kind: "run" | "doctor" },
  io: CliIo,
  logger: Logger,
): number | Promise<number> {
  const options: RunOptions = command.options;
  if (command.kind === "run") {
    refusePlatform(options, io);
  }
  if (command.kind === "doctor" && options.flags["issue"] === true) {
    return runDoctorIssue(issueRepo(io, logger), options.configPath, io);
  }
  const started = systemClock.monotonic();
  const startedAt = new Date(systemClock.now()).toISOString();
  const analysis = analyzeScope(
    {
      cwd: io.cwd,
      range: options.range,
      context: options.context,
      flags: flagLayer(options.flags),
      configPath: options.configPath,
      policyFrom: options.policyFrom,
      noStrictBaseline: options.noStrictBaseline,
    },
    { fs: io.fs, logger, env: io.env },
  );
  const scopeMs = Math.round(systemClock.monotonic() - started);
  // N-PM-30: a wouldfail Stop hook that ran here before and is now gone or cut short.
  const installed = io.fs.readFile(`${analysis.repo.gitDir}/wouldfail/${INSTALLED_FILE}`);
  for (const notice of installedNotices(io.fs, analysis.repo.root, parseInstalled(installed))) {
    io.stderr(`wouldfail: notice: ${notice}\n`);
  }
  if (command.kind === "doctor") {
    if (options.flags["mutants"] === true) {
      return doctorWithMutants(analysis, options, io, logger);
    }
    const unread = pythonTamperReadiness(
      analysis,
      options.context,
      {
        fs: io.fs,
        proc: io.proc ?? spawnSyncPort,
        env: io.env,
        tmp: io.fs.realpath(tmpdir()) ?? tmpdir(),
      },
      stringFlag(options, "python"),
    );
    const unreadPython =
      unread === null ? null : { files: unread.files, message: unread.cause.message };
    const runners = doctorRunners(analysis, io.fs);
    // Synchronous without Python (TC-DOC-001..003 run in process); Python resolves first.
    return runners.some((r) => r.kind === "pytest")
      ? doctorRunnersOf(analysis, options, io, logger).then((all) =>
          runDoctor(analysis, io, all, unreadPython),
        )
      : runDoctor(analysis, io, runners, unreadPython);
  }
  if (options.flags["dry-run"] === true) {
    refuseUnmeasurable(analysis);
    return dryRun(analysis, options, io, logger);
  }
  reportFormat(options);
  return runCommand(analysis, options, { io, logger, started, startedAt }, scopeMs);
}

function stringFlag(options: RunOptions, name: string): string | null {
  const value = options.flags[name];
  return typeof value === "string" ? value : null;
}

function dispatch(command: CliCommand, io: CliIo, logger: Logger): number | Promise<number> {
  switch (command.kind) {
    case "version":
      io.stdout(`${VERSION}\n`);
      return 0;
    case "help":
      io.stdout(helpText());
      return 0;
    case "hook":
      // D10 / AI C5: a hook never exits non-zero and never traps the agent.
      io.stdout(`${JSON.stringify({ systemMessage: HOOK_NOTICE })}\n`);
      return 0;
    case "schema":
      io.stdout(schemaText(command.name));
      return 0;
    case "report-path":
      io.stdout(renderReportPath(repoGitDir(io.cwd, { fs: io.fs, logger, env: io.env })));
      return 0;
    case "demo":
      return runDemo({
        exampleDir: findExampleDir(),
        typescript: Boolean(process.features.typescript),
        nodeVersion: process.version,
        prepare: (dir) => prepareDemoRepo(dir, { copyTree, logger, parentEnv: io.env }),
        run: async (cwd) => runCli([], { ...io, cwd }),
        stdout: io.stdout,
        verbose: command.verbose,
        // The same TMPDIR the OS would use, read from the CLI's env so a test can isolate it.
        ...(io.env["TMPDIR"] ? { tempRoot: io.env["TMPDIR"] } : {}),
        ...(io.onInterrupt === undefined ? {} : { onInterrupt: io.onInterrupt }),
      });
    case "init":
      return runInit(command.options, {
        fs: io.fs,
        proc: io.proc ?? NO_PROC,
        cwd: io.cwd,
        env: io.env,
        stdout: io.stdout,
        stderr: io.stderr,
        isTty: io.interactive === true,
        version: VERSION,
        pin: buildPin(),
      });
    case "run":
    case "doctor":
      return runScope(command, io, logger);
  }
}

/**
 * Runs the CLI and returns the exit code: a number, or a promise of one for the commands that
 * load a language front end (`--dry-run`, `doctor --mutants`). Never calls process.exit (02 §5.2).
 */
export function runCli(argv: readonly string[], io: CliIo): number | Promise<number> {
  let logger = createLogger({
    verbosity: "normal",
    format: "text",
    write: io.stderr,
    clock: systemClock,
  });
  // PLAN §3.6.8: hook mode is the token `hook` anywhere in argv, decided before parsing, so a bad
  // flag value next to it (`--fail-below abc hook claude`) never exits 2 and traps the agent.
  let hook = argv.some((arg, i) => arg === "hook" && argv[i - 1] !== "--context");
  const fail = (error: unknown): number => {
    if (hook) {
      io.stdout(`${JSON.stringify({ systemMessage: HOOK_NOTICE })}\n`);
      return 0;
    }
    const wrapped = toWouldfailError(error);
    logger.error(wrapped);
    if (wrapped.exitCode === 4) {
      // FR-103 / TC-CLI-008: the version goes with every bug report; the issue URL is a constant
      // with no repository data, paths or environment in it.
      io.stderr(`wouldfail ${VERSION} (node ${process.version}); report it at ${ISSUE_URL}\n`);
    }
    // FR-103: exit 4 is the one case where a stack trace is printed by default.
    if (!(error instanceof WouldfailError) && error instanceof Error && error.stack !== undefined) {
      io.stderr(`${error.stack}\n`);
    }
    return wrapped.exitCode;
  };
  try {
    const command = parseCliArgs(argv);
    hook ||= command.kind === "hook";
    if (command.kind === "run" || command.kind === "doctor") {
      const { verbosity, logFormat } = command.options;
      logger = createLogger({ verbosity, format: logFormat, write: io.stderr, clock: systemClock });
      logger.event("cli.start", { command: command.kind, argv: [...argv], node: process.version });
    }
    const code = dispatch(command, io, logger);
    return typeof code === "number" ? code : code.catch(fail);
  } catch (error: unknown) {
    return fail(error);
  }
}

/**
 * Bridge to python/wouldfail_helper.py (02 ADR-04, SEC-25).
 *
 * The helper always runs as `<python> -I -S <absolute helper path>` with its cwd set to a
 * run-private temporary directory, never the repository: `-I` drops the cwd, the script dir and
 * `PYTHONPATH` from `sys.path`, so a planted `ast.py` or `json.py` cannot shadow the standard
 * library (AB-38, TC-MUT-073). Files are passed by absolute path; one JSON request goes in on
 * stdin and one JSON response comes back on stdout.
 */
import { basename, isAbsolute } from "node:path";
import { WouldfailError } from "../../core/errors.ts";
import type { AsyncProcPort, FsPort, ProcPort, ProcResult } from "../../core/ports.ts";
import type { FactsResult } from "../../core/test-facts.ts";
import { parseFacts } from "./facts.ts";
import type { PythonEnvironment } from "./interpreter.ts";
import {
  HELPER_PROTOCOL,
  type HelperVersion,
  type PyFileSkip,
  type PyImportsResult,
  type PyMutant,
  type PyMutantsResult,
  type PyOperator,
  type PyValidateResult,
  parseImports,
  parseMutants,
  parseValidate,
  parseVersion,
} from "./protocol.ts";
import { type PyTestblocksResult, parseTestblocks } from "./testblocks.ts";

export const HELPER_FILE = "wouldfail_helper.py";
export const PLUGIN_FILE = "wouldfail_pytest.py";
/** Responses above this are refused before parsing (SEC-70 spirit: bounded input). */
export const MAX_HELPER_OUTPUT = 64 * 1024 * 1024;
export const HELPER_TIMEOUT_MS = 120_000;

export interface HelperDeps {
  readonly proc: ProcPort;
  /** The same port without blocking, for the long per-file calls a signal must interrupt. */
  readonly asyncProc?: AsyncProcPort;
  /**
   * The environment `probeEnvironment` returned for this interpreter. The bridge talks only to an
   * interpreter that passed the probe and its floors, and checks on first use that the helper
   * runs under the same version (P4-W3).
   */
  readonly environment: PythonEnvironment;
  /** Absolute path of the shipped helper. */
  readonly helperPath: string;
  /** Run-private temporary directory used as the cwd. Must not be inside the repository. */
  readonly cwd: string;
  /** Child environment; nothing is inherited implicitly. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** How messages name the interpreter (`displayPython`); never an absolute path (review m2). */
  readonly display?: string;
  /** Called with the argv and cwd of every spawn (for `--debug`). */
  readonly onSpawn?: (argv: readonly string[], cwd: string) => void;
}

export interface MutantsOptions {
  /** 1-based changed lines; `null` = every line. */
  readonly changedLines: readonly number[] | null;
  readonly operators?: Partial<Readonly<Record<PyOperator, boolean>>>;
  readonly skipCalls?: readonly string[];
  /**
   * Run the compile and bytecode checks now. Off by default: candidates are checked after caps
   * and sampling with `validate` (P4-W4 M4), so helper cost follows what runs.
   */
  readonly validate?: boolean;
  /** The file at the base ref: only used to see that nothing but type hints changed (PE-28). */
  readonly base?: Buffer | null;
  /** Standard typing modules the repository shadows; an import of one is code that runs. */
  readonly localTyping?: readonly string[];
}

/** Why the helper could not answer for a file; each is cannot-measure WF-E322 (P4-W1, M4). */
export type HelperFailure = "helper-timeout" | "helper-output-limit" | "helper-crash";

/** The helper argv (TC-MUT-073). */
export function helperArgv(python: string, helperPath: string): readonly string[] {
  return [python, "-I", "-S", helperPath];
}

/**
 * Finds a shipped Python asset in wouldfail's own package: walk up from `fromDir` (the bundle's
 * `dist/`, or `src/lang/py` in a checkout) to the first directory whose `package.json` names
 * `wouldfail`, and look only there (review m4: never a project's `python/` or `node_modules`).
 */
export function findPythonAsset(fs: FsPort, fromDir: string, name: string): string {
  let dir = fromDir.replace(/\/+$/, "");
  for (let depth = 0; depth < 8 && dir !== ""; depth++) {
    const manifest = fs.readFile(`${dir}/package.json`);
    if (manifest !== null && isOwnManifest(manifest)) {
      const candidate = `${dir}/python/${name}`;
      if (fs.lstat(candidate)?.kind === "file") {
        return candidate;
      }
      break;
    }
    dir = dir.slice(0, dir.lastIndexOf("/"));
  }
  throw new WouldfailError("WF-E401", `the bundled Python file ${name} is missing`);
}

function isOwnManifest(bytes: Buffer): boolean {
  try {
    return (JSON.parse(bytes.toString("utf8")) as { name?: unknown }).name === "wouldfail";
  } catch {
    return false;
  }
}

function describe(result: ProcResult): string {
  if (result.signal !== null) {
    return `killed by ${result.signal}`;
  }
  const tail = result.stderr.toString("utf8").trim().split("\n").slice(-1)[0] ?? "";
  return `exit ${String(result.status)}${tail ? `: ${tail.slice(0, 300)}` : ""}`;
}

function failureOf(result: ProcResult): HelperFailure | "not-started" | null {
  const error = result.spawnError ?? "";
  if (/ETIMEDOUT/.test(error)) {
    return "helper-timeout";
  }
  if (/ENOBUFS|maxBuffer/i.test(error)) {
    return "helper-output-limit";
  }
  if (result.spawnError !== null) {
    return "not-started";
  }
  // Exit 2 carries a JSON error the parser reports; anything else without JSON is a crash.
  return result.signal !== null || (result.status !== 0 && result.status !== 2)
    ? "helper-crash"
    : null;
}

/** What a per-file command worked on: the file's name, or how many files (no contents). */
function workedOn(request: Readonly<Record<string, unknown>>): string {
  const path = request["path"];
  if (typeof path === "string") {
    return basename(path);
  }
  const files = request["files"];
  return Array.isArray(files) ? `${files.length} file(s)` : "the changed files";
}

/**
 * The WF-E322 text for a per-file helper failure: the command, what it worked on and the time it
 * had, and which of our limit or an outside signal stopped it. Never stderr or file contents.
 * - helper-timeout: our own limit fired (the port reports ETIMEDOUT and then sends SIGTERM).
 * - helper-crash with a signal and no timeout: something outside wouldfail killed the helper.
 */
export function fileFailure(
  request: Readonly<Record<string, unknown>>,
  failure: HelperFailure,
  result: ProcResult,
  timeoutMs: number,
): { readonly message: string; readonly hint: string | undefined } {
  const what = `\`${String(request["command"])}\` on ${workedOn(request)}`;
  const limit = `${Math.round(timeoutMs / 1000)} s`;
  if (failure === "helper-timeout") {
    return {
      message: `the Python helper could not analyse a changed file: ${what} took longer than wouldfail's ${limit} limit and was stopped (${describe(result)} after ${Math.round(result.durationMs / 1000)} s)`,
      hint: "the machine may have been too busy: re-run with fewer jobs at once (`--concurrency`), or run `wouldfail doctor` to time the analysis of each changed file",
    };
  }
  if (failure === "helper-crash" && result.signal !== null) {
    return {
      message: `the Python helper could not analyse a changed file: ${what} was killed by ${result.signal} from outside wouldfail, inside its ${limit} limit`,
      hint: "something on the machine stopped the helper (a job runner, an out-of-memory killer or a timeout around wouldfail): re-run, and check what sends that signal; `wouldfail doctor` times each changed file",
    };
  }
  return {
    message: `the Python helper could not analyse a changed file (${failure}: ${what}, ${describe(result)})`,
    hint: undefined,
  };
}

export class PythonHelper {
  readonly #deps: HelperDeps;
  #checked = false;

  constructor(deps: HelperDeps) {
    if (!isAbsolute(deps.helperPath) || !isAbsolute(deps.cwd)) {
      throw new WouldfailError("WF-E401", "the Python helper needs absolute paths");
    }
    this.#deps = deps;
  }

  get #timeoutMs(): number {
    return this.#deps.timeoutMs ?? HELPER_TIMEOUT_MS;
  }

  get #name(): string {
    return this.#deps.display ?? basename(this.#deps.environment.python);
  }

  /** One spawn. `file` marks a per-file command, whose failures are WF-E322, not exit 4. */
  #spawn(request: Readonly<Record<string, unknown>>) {
    const deps = this.#deps;
    const [binary, ...args] = helperArgv(deps.environment.python, deps.helperPath);
    deps.onSpawn?.([binary as string, ...args], deps.cwd);
    const options = {
      cwd: deps.cwd,
      env: deps.env,
      input: JSON.stringify(request),
      maxBuffer: MAX_HELPER_OUTPUT,
      timeoutMs: deps.timeoutMs ?? HELPER_TIMEOUT_MS,
    };
    return { binary: binary as string, args, options };
  }

  #call(request: Readonly<Record<string, unknown>>, file: boolean): Buffer {
    const { binary, args, options } = this.#spawn(request);
    return this.#check(request, file, this.#deps.proc.run(binary, args, options));
  }

  #check(request: Readonly<Record<string, unknown>>, file: boolean, result: ProcResult): Buffer {
    const failure = failureOf(result);
    if (failure === "not-started") {
      throw new WouldfailError(
        "WF-E305",
        `the Python interpreter could not be started: ${this.#name} (${result.spawnError ?? ""})`,
      );
    }
    if (failure !== null && file) {
      const { message, hint } = fileFailure(request, failure, result, this.#timeoutMs);
      throw new WouldfailError("WF-E322", message, hint, { reason: failure });
    }
    if (failure !== null) {
      throw new WouldfailError(
        "WF-E401",
        `the Python helper failed on \`${String(request["command"])}\`: ${failure}, ${describe(result)}`,
      );
    }
    return result.stdout;
  }

  version(): HelperVersion {
    const version = parseVersion(this.#call({ command: "version" }, false));
    if (version.protocol !== HELPER_PROTOCOL) {
      throw new WouldfailError(
        "WF-E401",
        `the Python helper speaks protocol ${version.protocol}, expected ${HELPER_PROTOCOL}`,
      );
    }
    const probed = this.#deps.environment.version.slice(0, 3).join(".");
    if (version.python.join(".") !== probed) {
      throw new WouldfailError(
        "WF-E305",
        `${this.#name} answered as Python ${version.python.join(".")}, but the probe found ${probed}`,
      );
    }
    return version;
  }

  /** Every per-file command first checks, once, that the helper runs under the probed Python. */
  #fileCall(request: Readonly<Record<string, unknown>>): Buffer {
    if (!this.#checked) {
      this.version();
      this.#checked = true;
    }
    return this.#call(request, true);
  }

  /**
   * Candidates for one file. `source` is the bytes the caller read from `path`. Every span must
   * hold exactly its `originalBytes`, and every duplicate must splice to its target's bytes, or
   * the answer is refused (no guessed splices).
   */
  mutants(path: string, source: Buffer, options: MutantsOptions): PyMutantsResult {
    const request = mutantsRequest(path, options);
    return checked(source, parseMutants(this.#fileCall(request), source.length));
  }
  /**
   * `mutants` without blocking the event loop (P4-F3): a signal can run its handler meanwhile, and
   * `signal` kills the child. Returns null when aborted. Falls back to the blocking call when no
   * async port was given.
   */
  async mutantsAsync(
    path: string,
    source: Buffer,
    options: MutantsOptions,
    signal: AbortSignal,
  ): Promise<PyMutantsResult | null> {
    const port = this.#deps.asyncProc;
    if (port === undefined) {
      return this.mutants(path, source, options);
    }
    if (!this.#checked) {
      this.version();
      this.#checked = true;
    }
    const request = mutantsRequest(path, options);
    const { binary, args, options: spawn } = this.#spawn(request);
    const result = await port.run(binary, args, { ...spawn, signal });
    if (signal.aborted) {
      return null;
    }
    return checked(source, parseMutants(this.#check(request, true, result), source.length));
  }

  validate(
    path: string,
    splices: readonly {
      readonly start: number;
      readonly end: number;
      readonly replacement: string;
    }[],
  ): PyValidateResult[] | PyFileSkip {
    return parseValidate(
      this.#fileCall({ command: "validate", path, mutants: splices }),
      splices.length,
    );
  }

  imports(request: {
    readonly root: string;
    readonly files: readonly string[];
    readonly tests: readonly string[];
    readonly targets: readonly string[];
    readonly pythonpath: readonly string[];
  }): PyImportsResult {
    return parseImports(this.#fileCall({ command: "imports", ...request }), request.targets);
  }

  testblocks(path: string): PyTestblocksResult {
    return parseTestblocks(this.#fileCall({ command: "testblocks", path }));
  }

  /**
   * Tamper facts for file versions sent inline (base-ref blobs need no temp file). `key` only
   * pairs answers with requests; `name` is used in parse-error messages.
   */
  facts(
    files: ReadonlyArray<{ readonly key: string; readonly name: string; readonly bytes: Buffer }>,
  ): Map<string, FactsResult> {
    const request = {
      command: "facts",
      files: files.map((f) => ({ key: f.key, name: f.name, data: f.bytes.toString("base64") })),
    };
    return parseFacts(
      this.#fileCall(request),
      files.map((f) => f.key),
    );
  }
}

function mutantsRequest(path: string, options: MutantsOptions): Readonly<Record<string, unknown>> {
  return {
    command: "mutants",
    path,
    changedLines: options.changedLines,
    operators: options.operators ?? {},
    skipCalls: options.skipCalls ?? [],
    validate: options.validate ?? false,
    ...(options.base === undefined || options.base === null
      ? {}
      : { base: options.base.toString("base64") }),
    ...((options.localTyping ?? []).length === 0 ? {} : { localTyping: options.localTyping }),
  };
}

function checked(source: Buffer, result: PyMutantsResult): PyMutantsResult {
  if (result.skipped === null) {
    checkSpans(source, result.mutants);
  }
  return result;
}

function checkSpans(source: Buffer, mutants: readonly PyMutant[]): void {
  for (const [index, m] of mutants.entries()) {
    if (!source.subarray(m.start, m.end).equals(m.originalBytes)) {
      throw new WouldfailError(
        "WF-E401",
        `the Python helper's span ${m.start}..${m.end} does not match the file (changed while reading?)`,
      );
    }
    const target = m.duplicateOf === null ? undefined : mutants[m.duplicateOf];
    if (target !== undefined && !spliceBytes(source, m).equals(spliceBytes(source, target))) {
      throw new WouldfailError("WF-E401", `mutant ${index} is not a duplicate of ${m.duplicateOf}`);
    }
  }
}

/** Applies one helper splice to the file bytes: only `[start, end)` changes (TC-MUT-069). */
export function spliceBytes(
  source: Buffer,
  mutant: { readonly start: number; readonly end: number; readonly replacementBytes: Buffer },
): Buffer {
  return Buffer.concat([
    source.subarray(0, mutant.start),
    mutant.replacementBytes,
    source.subarray(mutant.end),
  ]);
}

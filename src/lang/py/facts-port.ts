/**
 * The Python facts port for the tamper engine (02 §2.10, PR5-9): the stdlib-only helper run as
 * `python -I -S`, so nothing from the repository is imported. Which interpreter is the caller's
 * choice (PS-18 to PS-22): precheck tries every trusted directory in turn and never `PATH`;
 * analyze adds `PATH` minus the workspace, RUNNER_TEMP and HOME (the tool cache lifts only the
 * HOME refusal); the CLI and hook use `PATH` outside the repository. On darwin Apple's launcher
 * is never run. The first that is 3.10 or newer wins. No pytest is needed.
 * The helper parses the change's own test files, so a file can make it crash or stall. When the
 * one call for all files fails, each file is read again alone under a shared time cap: a file
 * that fails alone, or is not reached before the cap, is skipped with the reason in its detail
 * (WF-E327, class repo), and the rest are read normally. Nothing is left silently clean.
 */
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { FsPort, ProcPort } from "../../core/ports.ts";
import type { FactsResult } from "../../core/test-facts.ts";
import { insideAny, withoutAppleLauncher } from "../../core/trusted-bin.ts";
import { findPythonAsset, HELPER_FILE, PythonHelper } from "./helper.ts";
import { atLeast, PYTHON_FLOOR } from "./interpreter.ts";

/** `python3` first; versioned names catch a `python3` on PATH that is older than the floor. */
const PYTHON_NAMES = [
  "python3",
  "python3.14",
  "python3.13",
  "python3.12",
  "python3.11",
  "python3.10",
];
const VERSION_PROBE = "import sys; print(*sys.version_info[:3]); print(sys.implementation.name)";

/** Structurally the tamper engine's `FactsPort` (lang/py may not import tamper). */
export interface FactsPort {
  facts(
    files: ReadonlyArray<{ readonly key: string; readonly name: string; readonly bytes: Buffer }>,
  ): ReadonlyMap<string, FactsResult>;
}

export interface FactsPortDeps {
  readonly fs: FsPort;
  readonly proc: ProcPort;
  /** Absolute interpreter path. */
  readonly python: string;
  /** A directory outside the repository, used as the helper's cwd. */
  readonly cwd: string;
  /** Where to start looking for wouldfail's own `python/` directory; defaults to this module. */
  readonly fromDir?: string;
  /** Milliseconds, for the retry cap; defaults to `performance.now`. */
  readonly now?: () => number;
}

/** The one call for every file. */
export const FACTS_BATCH_MS = 15_000;
/** All per-file retries together, so many bad files cannot use up the hook's budget. */
export const FACTS_RETRY_MS = 15_000;
/** One per-file retry. */
export const FACTS_FILE_MS = 5_000;

/** Detail prefixes of per-file failures; check.ts words them as the WF-E327 reason. */
export const HELPER_FAILED_ON = "made the Python helper fail or time out";
export const HELPER_NOT_REACHED = "was not read before the Python helper's time cap ran out";

/** The port, or null when the interpreter cannot run or is older than the floor. */
export function pythonFactsPort(deps: FactsPortDeps): FactsPort | null {
  if (!isAbsolute(deps.python) || !isAbsolute(deps.cwd)) {
    return null;
  }
  const probe = deps.proc.run(deps.python, ["-I", "-S", "-c", VERSION_PROBE], {
    cwd: deps.cwd,
    env: {},
    timeoutMs: 20_000,
    maxBuffer: 64 * 1024,
  });
  const [line = "", impl = ""] = probe.stdout.toString("utf8").trim().split("\n");
  const version = line.split(" ").map(Number);
  if (
    probe.spawnError !== null ||
    probe.status !== 0 ||
    version.length !== 3 ||
    version.some((n) => !Number.isInteger(n)) ||
    !atLeast(version, PYTHON_FLOOR)
  ) {
    return null;
  }
  let helperPath: string;
  try {
    helperPath = findPythonAsset(
      deps.fs,
      deps.fromDir ?? dirname(fileURLToPath(import.meta.url)),
      HELPER_FILE,
    );
  } catch {
    return null;
  }
  const helper = (timeoutMs: number) =>
    new PythonHelper({
      proc: deps.proc,
      environment: {
        python: deps.python,
        version,
        implementation: impl.trim() || "cpython",
        pytest: null,
        xdist: false,
        cov: false,
        randomly: false,
        pytestPlugins: [],
      },
      helperPath,
      cwd: deps.cwd,
      env: {},
      timeoutMs,
    });
  const now = deps.now ?? (() => performance.now());
  return {
    facts(files) {
      try {
        return helper(FACTS_BATCH_MS).facts(files);
      } catch {
        return oneByOne(files, helper, now);
      }
    },
  };
}

type Inline = { readonly key: string; readonly name: string; readonly bytes: Buffer };

/** Each file alone, within FACTS_RETRY_MS in total; failures and files not reached are skipped. */
function oneByOne(
  files: readonly Inline[],
  helper: (timeoutMs: number) => PythonHelper,
  now: () => number,
): Map<string, FactsResult> {
  const out = new Map<string, FactsResult>();
  const deadline = now() + FACTS_RETRY_MS;
  for (const file of files) {
    const left = Math.floor(deadline - now());
    if (left < 1) {
      out.set(file.key, { kind: "skipped", reason: "parse-error", detail: HELPER_NOT_REACHED });
      continue;
    }
    try {
      for (const [key, result] of helper(Math.min(FACTS_FILE_MS, left)).facts([file])) {
        out.set(key, result);
      }
    } catch (error: unknown) {
      const why = error instanceof Error ? error.message : String(error);
      out.set(file.key, {
        kind: "skipped",
        reason: "parse-error",
        detail: `${HELPER_FAILED_ON} (${why.slice(0, 160)})`,
      });
    }
  }
  return out;
}

/** Extra rules for `pathPythons`. */
export interface PathPythonOptions {
  /** Defaults to `process.platform`; darwin never runs Apple's launcher (PS-20). */
  readonly platform?: string;
  /** Real paths under these are always refused (Action: workspace, RUNNER_TEMP; PS-19). */
  readonly refuse?: readonly string[];
  /** Refused unless also under `allow` (Action: HOME, with RUNNER_TOOL_CACHE allowed; PS-22). */
  readonly refuseUnlessAllowed?: readonly string[];
  readonly allow?: readonly string[];
}

/**
 * `python3` candidates in `PATH` order: absolute entries only, real path outside `repoRoot`, so
 * the change cannot plant the interpreter that reads its own tests, never under `refuse`, and
 * under `refuseUnlessAllowed` only inside `allow`. Action mode puts the trusted system Pythons first (R-PM3, PR5-9, PS-19).
 */
export function pathPythons(
  fs: FsPort,
  env: Readonly<Record<string, string | undefined>>,
  repoRoot: string,
  options: PathPythonOptions = {},
): string[] {
  const root = (fs.realpath(repoRoot) ?? repoRoot).replace(/\/+$/, "");
  const platform = options.platform ?? process.platform;
  const executable = (path: string): string | null => {
    const real = fs.realpath(path);
    const stat = real === null ? null : fs.lstat(real);
    return real !== null && stat?.kind === "file" && (stat.mode & 0o111) !== 0 ? real : null;
  };
  const allowed = (real: string) =>
    !(real === root || real.startsWith(`${root}/`)) &&
    !insideAny(real, options.refuse ?? []) &&
    (!insideAny(real, options.refuseUnlessAllowed ?? []) || insideAny(real, options.allow ?? []));
  const out: string[] = [];
  for (const name of PYTHON_NAMES) {
    for (const dir of (env["PATH"] ?? "").split(":")) {
      if (!isAbsolute(dir)) {
        continue;
      }
      const real = executable(`${dir.replace(/\/+$/, "")}/${name}`);
      if (real !== null && allowed(real)) {
        out.push(...withoutAppleLauncher(real, platform, executable).filter(allowed));
      }
    }
  }
  return [...new Set(out)];
}

/** The port from the first candidate that runs and meets the floor, or null. */
export function firstFactsPort(
  candidates: readonly string[],
  deps: Omit<FactsPortDeps, "python">,
): FactsPort | null {
  for (const python of candidates) {
    const port = pythonFactsPort({ ...deps, python });
    if (port !== null) {
      return port;
    }
  }
  return null;
}

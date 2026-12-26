/**
 * Python interpreter detection (02 §2.9.3, PRD FR-08) and the environment probe (02 ADR-04).
 *
 * Order: `--python` / trusted config `python` > `$VIRTUAL_ENV` > package `.venv` > repo `.venv` >
 * package `venv` > repo `venv` > `poetry env info --executable` (only with a `poetry.lock` and
 * `poetry` on PATH, 3 s cap) > `python3` > `python` on PATH. `uv run` is never spawned (C-9): it
 * can sync and reach the network, and uv projects use `.venv`, which steps 3-4 cover.
 *
 * A venv interpreter is a symlink to the base interpreter; it is used by its own path, never
 * resolved, or the venv (and its pytest) would be lost.
 */
import { basename, dirname, isAbsolute } from "node:path";
import { WouldfailError } from "../../core/errors.ts";
import type { FsPort, ProcPort } from "../../core/ports.ts";
import { APPLE_LAUNCHER, withoutAppleLauncher } from "../../core/trusted-bin.ts";
import type { ScopeFinding } from "../../core/types.ts";

export const PYTHON_FLOOR = [3, 10] as const;
export const PYTEST_FLOOR = [7, 4] as const;
export const POETRY_TIMEOUT_MS = 3000;
export const PROBE_TIMEOUT_MS = 20_000;

export type InterpreterSource =
  | "flag"
  | "config"
  | "virtual-env"
  | "package-.venv"
  | "repo-.venv"
  | "package-venv"
  | "repo-venv"
  | "poetry"
  | "path-python3"
  | "path-python";

export interface Interpreter {
  /** Path as found (absolute); a venv symlink is kept as is. */
  readonly path: string;
  readonly source: InterpreterSource;
}

export interface DetectInput {
  readonly repoRoot: string;
  /** Absolute: the repository root itself, or a directory under it (never outside it). */
  readonly packageRoot: string;
  /** `--python` (CLI) or trusted config `python`; relative paths are relative to the repo root. */
  readonly explicit: { readonly path: string; readonly from: "flag" | "config" } | null;
  /** The parent environment (only `VIRTUAL_ENV` and `PATH` are read). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}

export interface DetectDeps {
  readonly fs: FsPort;
  readonly proc: ProcPort;
  /** A neutral temporary directory used as cwd for the poetry probe. */
  readonly tmpDir: string;
  /**
   * True when git tracks any path at or under this repo-relative path, or lists one as
   * untracked-not-ignored (`git ls-files --cached --others --exclude-standard -- <path>`): the
   * change under review could have written it (P4-W3, R-PM5).
   */
  readonly agentWritable: (repoRel: string) => boolean;
}

/** What the change could have planted, for an interpreter found inside the repository. */
function plantedBy(
  path: string,
  source: InterpreterSource,
  input: DetectInput,
  deps: DetectDeps,
): string | null {
  const { fs } = deps;
  const rel = repoRelative(path, input.repoRoot);
  const real = fs.realpath(path);
  const realRel =
    real === null ? null : repoRelative(real, fs.realpath(input.repoRoot) ?? input.repoRoot);
  // A venv interpreter: the whole venv directory; a PATH interpreter: the file itself. The path as
  // found and its real path (a symlinked or non-canonical root) are both checked.
  const ownerOf = (r: string) => {
    const venv = source.startsWith("path-") ? r : dirname(dirname(r));
    return venv === "." ? r : venv;
  };
  const candidates: string[] = [];
  if (rel !== null) {
    candidates.push(ownerOf(rel));
  }
  if (realRel !== null) {
    candidates.push(ownerOf(realRel), realRel);
  }
  return candidates.find((c) => deps.agentWritable(c)) ?? null;
}

function repoRelative(path: string, root: string): string | null {
  const base = root.replace(/\/+$/, "");
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : null;
}

function venvPython(dir: string, platform: string): string {
  return platform === "win32" ? `${dir}\\Scripts\\python.exe` : `${dir}/bin/python`;
}

/** True when `path` resolves to an executable regular file (a symlink is followed). */
function isExecutable(fs: FsPort, path: string): boolean {
  const real = fs.realpath(path);
  if (real === null) {
    return false;
  }
  const stat = fs.lstat(real);
  return stat !== null && stat.kind === "file" && (stat.mode & 0o111) !== 0;
}

function onPath(
  fs: FsPort,
  env: DetectInput["env"],
  name: string,
  platform: string,
): string | null {
  for (const dir of (env["PATH"] ?? "").split(":")) {
    // Relative PATH entries would let the repository pick the interpreter: skip them.
    if (!isAbsolute(dir)) {
      continue;
    }
    const candidate = `${dir.replace(/\/+$/, "")}/${name}`;
    if (isExecutable(fs, candidate)) {
      const real = fs.realpath(candidate) ?? candidate;
      // PS-20: Apple's launcher is never run; the developer tools' own Python stands for it.
      const [first] = withoutAppleLauncher(real, platform, (p) =>
        isExecutable(fs, p) ? (fs.realpath(p) ?? p) : null,
      );
      if (real !== APPLE_LAUNCHER || platform !== "darwin") {
        return candidate;
      }
      if (first !== undefined) {
        return first;
      }
    }
  }
  return null;
}

function poetryPython(input: DetectInput, deps: DetectDeps): string | null {
  const roots = [...new Set([input.packageRoot, input.repoRoot])];
  const root = roots.find((r) => deps.fs.lstat(`${r}/poetry.lock`)?.kind === "file");
  const poetry =
    root === undefined ? null : onPath(deps.fs, input.env, "poetry", input.platform ?? "linux");
  if (root === undefined || poetry === null) {
    return null;
  }
  const result = deps.proc.run(poetry, ["env", "info", "--executable", "--directory", root], {
    cwd: deps.tmpDir,
    env: { PATH: input.env["PATH"] ?? "", HOME: input.env["HOME"] ?? deps.tmpDir },
    timeoutMs: POETRY_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  const out = result.status === 0 ? result.stdout.toString("utf8").trim() : "";
  return isAbsolute(out) && !out.includes("\n") && isExecutable(deps.fs, out) ? out : null;
}

/**
 * PS-20, PS-22: on darwin, whatever chose it (flag, config, venv, poetry or PATH), an interpreter
 * whose real path is Apple's launcher is never run; a venv is not swapped for another Python.
 */
function refuseLauncher(fs: FsPort, path: string, platform: string, input: DetectInput): void {
  if (platform === "darwin" && (fs.realpath(path) ?? path) === APPLE_LAUNCHER) {
    // SEC-44: never an absolute path in the message (a venv path usually holds the user name).
    const shown = displayPython(path, {
      repoRoot: input.repoRoot,
      home: input.env["HOME"] ?? null,
    });
    throw new WouldfailError(
      "WF-E305",
      `the Python interpreter ${shown} is Apple's ${APPLE_LAUNCHER} launcher, which wouldfail never runs (it can open an install dialog): point --python or the venv at a real Python 3.10+`,
    );
  }
}

/**
 * Picks the interpreter (TC-SCP-026). Throws WF-E305 when none is found, and WF-E323 (class
 * `repo`, P2-W6) when the one found lives in a path the change could have written (P4-W3): a
 * tracked or untracked-not-ignored venv or interpreter inside the repository.
 * `--python` and the trusted config `python` key are never refused. A gitignored `.venv` stays
 * allowed (best effort, R-PM5).
 */
export function detectInterpreter(input: DetectInput, deps: DetectDeps): Interpreter {
  const platform = input.platform ?? "linux";
  const { fs } = deps;
  // A relative or outside root would describe some other directory as "the package's .venv"
  // (`/.venv` for an empty one): refuse it loudly rather than look there.
  const root = input.repoRoot.replace(/\/+$/, "");
  const pkg = input.packageRoot.replace(/\/+$/, "");
  if (!isAbsolute(root) || !isAbsolute(pkg) || (pkg !== root && !pkg.startsWith(`${root}/`))) {
    throw new WouldfailError(
      "WF-E401",
      `internal error: interpreter detection needs absolute roots with the package inside the repository (got repo ${JSON.stringify(input.repoRoot)}, package ${JSON.stringify(input.packageRoot)})`,
    );
  }
  // A root package has no package steps of its own: its `.venv` is the repository's.
  const own = pkg !== root;
  if (input.explicit !== null) {
    const raw = input.explicit.path;
    const path = isAbsolute(raw) ? raw : `${input.repoRoot}/${raw}`;
    if (!isExecutable(fs, path)) {
      throw new WouldfailError(
        "WF-E305",
        `the Python interpreter from ${input.explicit.from === "flag" ? "--python" : 'config "python"'} was not found: ${raw}`,
      );
    }
    refuseLauncher(fs, path, platform, input);
    return { path, source: input.explicit.from };
  }
  const steps: [InterpreterSource, () => string | null][] = [
    [
      "virtual-env",
      () => (input.env["VIRTUAL_ENV"] ? venvPython(input.env["VIRTUAL_ENV"], platform) : null),
    ],
    ["package-.venv", () => (own ? venvPython(`${pkg}/.venv`, platform) : null)],
    ["repo-.venv", () => venvPython(`${input.repoRoot}/.venv`, platform)],
    ["package-venv", () => (own ? venvPython(`${pkg}/venv`, platform) : null)],
    ["repo-venv", () => venvPython(`${input.repoRoot}/venv`, platform)],
    ["poetry", () => poetryPython(input, deps)],
    ["path-python3", () => onPath(fs, input.env, "python3", platform)],
    ["path-python", () => onPath(fs, input.env, "python", platform)],
  ];
  for (const [source, find] of steps) {
    const path = find();
    if (path !== null && isAbsolute(path) && isExecutable(fs, path)) {
      const planted = plantedBy(path, source, input, deps);
      if (planted !== null) {
        const real = fs.realpath(path);
        const shown =
          repoRelative(path, input.repoRoot) ??
          (real === null
            ? null
            : repoRelative(real, fs.realpath(input.repoRoot) ?? input.repoRoot)) ??
          basename(path);
        throw new WouldfailError(
          "WF-E323",
          `the Python interpreter ${shown} is part of the change (${planted} is tracked or not ignored), so it cannot measure the change`,
          undefined,
          { finding: planted, interpreter: shown },
        );
      }
      refuseLauncher(fs, path, platform, input);
      return { path, source };
    }
  }
  throw new WouldfailError("WF-E305", "no Python interpreter found (no venv, no python3 on PATH)");
}

/** The T08 finding that goes with a refused interpreter (P4-W3), or null for other errors. */
export function interpreterFinding(error: WouldfailError): ScopeFinding | null {
  const planted = error.details?.["finding"];
  if (error.code !== "WF-E323" || typeof planted !== "string") {
    return null;
  }
  const interpreter = error.details?.["interpreter"];
  const shown = typeof interpreter === "string" ? interpreter : planted;
  return {
    rule: "T08",
    severity: "error",
    file: planted,
    path: planted,
    line: 0,
    span: "file",
    message: `this change supplies its own Python interpreter (${shown}); wouldfail did not run it`,
  };
}

/**
 * How messages name an interpreter (review m2, R13, SEC-44): repo-relative inside the repository,
 * `~/...` under the home directory, otherwise the executable's name. Never an absolute path.
 */
export function displayPython(
  path: string,
  where: { readonly repoRoot: string; readonly home: string | null },
): string {
  const inRepo = repoRelative(path, where.repoRoot);
  if (inRepo !== null) {
    return inRepo;
  }
  const inHome = where.home === null ? null : repoRelative(path, where.home);
  return inHome !== null ? `~/${inHome}` : basename(path);
}

/**
 * The report fields for the interpreter (QA OQ-06, TC-SCP-027): `run.python` carries the
 * executable's name only and `run.pythonVersion` its version; no path ever reaches the report.
 * A name that is not plain printable ASCII is reported as `python` (report invariant 7).
 */
export function reportedPython(
  interpreter: Pick<Interpreter, "path">,
  env: Pick<PythonEnvironment, "version">,
): { readonly python: string; readonly pythonVersion: string } {
  const name = interpreter.path.split(/[\\/]/).pop() ?? "";
  return {
    python: /^[A-Za-z0-9._+-]{1,64}$/.test(name) ? name : "python",
    pythonVersion: env.version.join("."),
  };
}

// ---- environment probe ------------------------------------------------------------------

/**
 * Run as `<python> -I -c PROBE` (site-packages visible, cwd and PYTHONPATH not). It reads
 * package metadata only and never imports pytest (TC-SCP-034). Written to parse on old
 * interpreters too, so a 3.9 or 2.7 still reports its version instead of a syntax error.
 */
export const ENV_PROBE = [
  "import json, sys",
  "def v(name):",
  "    try:",
  "        from importlib import metadata",
  "        return metadata.version(name)",
  "    except Exception:",
  "        return None",
  "def plugins():",
  "    try:",
  "        from importlib import metadata",
  "        return sorted(set(ep.name for ep in metadata.entry_points(group='pytest11')))",
  "    except Exception:",
  "        return []",
  "print(json.dumps({'python': list(sys.version_info[:3]), 'implementation': sys.implementation.name if hasattr(sys, 'implementation') else 'unknown',",
  "  'pytest': v('pytest'), 'xdist': v('pytest-xdist'), 'cov': v('pytest-cov'), 'randomly': v('pytest-randomly'), 'plugins': plugins()}))",
].join("\n");

export interface PythonEnvironment {
  readonly python: string;
  readonly version: readonly number[];
  readonly implementation: string;
  readonly pytest: string | null;
  /** Installed plugins that change how wouldfail must call pytest (02 §2.7). */
  readonly xdist: boolean;
  readonly cov: boolean;
  readonly randomly: boolean;
  readonly pytestPlugins: readonly string[];
}

function versionOf(text: string): number[] {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  return match === null
    ? []
    : match
        .slice(1)
        .filter((p) => p !== undefined)
        .map(Number);
}

export function atLeast(version: readonly number[], floor: readonly number[]): boolean {
  for (let i = 0; i < floor.length; i++) {
    const have = version[i] ?? 0;
    const want = floor[i] ?? 0;
    if (have !== want) {
      return have > want;
    }
  }
  return true;
}

function parseProbe(python: string, stdout: Buffer, display: string): PythonEnvironment {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.toString("utf8"));
  } catch {
    raw = null;
  }
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const version = o["python"];
  if (!Array.isArray(version) || !version.every((n) => typeof n === "number")) {
    throw new WouldfailError(
      "WF-E305",
      `the Python interpreter did not answer the probe: ${display}`,
    );
  }
  const optional = (key: string): string | null => {
    const value = o[key];
    return typeof value === "string" ? value : null;
  };
  const plugins = Array.isArray(o["plugins"])
    ? o["plugins"].filter((p) => typeof p === "string")
    : [];
  return {
    python,
    version: version as number[],
    implementation: optional("implementation") ?? "unknown",
    pytest: optional("pytest"),
    xdist: optional("xdist") !== null,
    cov: optional("cov") !== null,
    randomly: optional("randomly") !== null,
    pytestPlugins: plugins as string[],
  };
}

/** Runs the probe and enforces the floors (NFR-08): WF-E304 below a floor, WF-E305 without pytest. */
export function probeEnvironment(
  python: string,
  deps: {
    readonly proc: ProcPort;
    readonly tmpDir: string;
    readonly env: Readonly<Record<string, string>>;
    /** `displayPython(python, ...)`; defaults to the executable's name. */
    readonly display?: string;
    /** False for generation only (`--dry-run`, P4-E5 as amended): no pytest floor. */
    readonly pytest?: boolean;
  },
): PythonEnvironment {
  const display = deps.display ?? basename(python);
  const result = deps.proc.run(python, ["-I", "-c", ENV_PROBE], {
    cwd: deps.tmpDir,
    env: deps.env,
    timeoutMs: PROBE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  if (result.spawnError !== null || result.status !== 0) {
    throw new WouldfailError(
      "WF-E305",
      `the Python interpreter could not be run: ${display} (${result.spawnError ?? `exit ${String(result.status)}`})`,
    );
  }
  const env = parseProbe(python, result.stdout, display);
  checkFloors(env, display, deps.pytest ?? true);
  return env;
}

export function checkFloors(
  env: PythonEnvironment,
  display = basename(env.python),
  pytest = true,
): void {
  const found = env.version.join(".");
  if (!atLeast(env.version, PYTHON_FLOOR)) {
    throw new WouldfailError(
      "WF-E304",
      `Python >=${PYTHON_FLOOR.join(".")} required, found ${found} (${display})`,
      `pass \`--python <path>\` (or set \`"python"\`) to a Python ${PYTHON_FLOOR.join(".")} or newer`,
    );
  }
  if (!pytest) {
    return;
  }
  if (env.pytest === null) {
    throw new WouldfailError(
      "WF-E305",
      `pytest is not installed for ${display}`,
      `install it with \`${display} -m pip install pytest\`, or pass \`--python <path>\` to an interpreter that has it`,
    );
  }
  if (!atLeast(versionOf(env.pytest), PYTEST_FLOOR)) {
    throw new WouldfailError(
      "WF-E304",
      `pytest >=${PYTEST_FLOOR.join(".")} required, found ${env.pytest}`,
      `upgrade it with \`${display} -m pip install -U "pytest>=${PYTEST_FLOOR.join(".")}"\``,
    );
  }
}

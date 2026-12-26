/**
 * Finds real Python interpreters (>= 3.10) for tests that run the helper.
 * - `WOULDFAIL_TEST_PYTHONS` (colon-separated paths), when set, is the only source: a CI leg
 *   labelled "Python X" must never run the helper or the tamper facts on another interpreter
 *   found on PATH. A set variable with no working Python 3.10+ in it fails by name.
 * - Unset: `python3.10`..`python3.14` and `python3` are looked up on PATH. Tests skip when none
 *   is found (and fail by name under CI, see py-project.ts and tamper.ts).
 * - The system `/usr/bin/python3` is never run, by either route (PS-20).
 * Each suite prints the interpreters it picked, with their exact paths and versions.
 */
import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** PS-20: the system interpreter in /usr/bin is never run, by path or through a link. */
export function isSystemPython(path: string): boolean {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // a path that does not exist is not the system Python
  }
  return path.startsWith("/usr/bin/") || real.startsWith("/usr/bin/");
}

/** `name` on PATH, skipping the system interpreter, or null. */
function onPath(name: string): string | null {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") {
      continue;
    }
    const candidate = join(dir, name);
    if (isSystemPython(candidate)) {
      continue;
    }
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // not here
    }
  }
  return null;
}

interface Found {
  readonly minor: number;
  readonly version: string;
  readonly path: string;
}

/** A Python 3.10+ at `python`: its minor version, exact version and path, or null. */
function inspect(python: string): Found | null {
  if (isSystemPython(python)) {
    return null;
  }
  const code =
    "import sys; print(sys.version_info[0], sys.version_info[1], sys.version.split()[0], sys.executable)";
  const result = spawnSync(python, ["-I", "-c", code], { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) {
    return null;
  }
  const [major, minor, version, ...rest] = result.stdout.trim().split(" ");
  if (Number(major) !== 3 || Number(minor) < 10) {
    return null;
  }
  return { minor: Number(minor), version: version ?? "", path: rest.join(" ") };
}

function listed(name: string): string[] {
  return (process.env[name] ?? "").split(":").filter((p) => p !== "");
}

function announce(what: string, source: string, picked: readonly Found[]): void {
  const list = picked.map((f) => `${f.path} (${f.version})`).join(", ") || "none";
  process.stderr.write(`[wouldfail tests] ${what} from ${source}: ${list}\n`);
}

let cached: readonly Found[] | null = null;

function found(): readonly Found[] {
  if (cached !== null) {
    return cached;
  }
  const fromEnv = listed("WOULDFAIL_TEST_PYTHONS");
  const candidates =
    fromEnv.length > 0
      ? fromEnv
      : ["python3.10", "python3.11", "python3.12", "python3.13", "python3.14", "python3"]
          .map(onPath)
          .filter((p): p is string => p !== null);
  const seen = new Map<number, Found>();
  for (const python of candidates) {
    const f = inspect(python);
    if (f !== null && !seen.has(f.minor)) {
      seen.set(f.minor, f);
    }
  }
  if (fromEnv.length > 0 && seen.size === 0) {
    throw new Error(
      `WOULDFAIL_TEST_PYTHONS is set, but none of it is a working Python 3.10+: ${fromEnv.join(", ")}`,
    );
  }
  cached = [...seen.values()].sort((a, b) => a.minor - b.minor);
  announce("Python", fromEnv.length > 0 ? "WOULDFAIL_TEST_PYTHONS" : "PATH", cached);
  return cached;
}

/** Every distinct usable interpreter (one per minor version), oldest first. */
export function testPythons(): readonly string[] {
  return found().map((f) => f.path);
}

/** One usable interpreter (absolute path), or null. */
export function testPython(): string | null {
  return testPythons()[0] ?? null;
}

let withPytest: readonly string[] | null = null;

/**
 * Interpreters that can run pytest (>= 7.4) for the end-to-end Python tests:
 * `WOULDFAIL_TEST_PYTEST_PYTHONS` (colon-separated, e.g. one venv per CI matrix leg) alone when
 * set, failing by name if none of it has pytest; otherwise any `testPythons()` interpreter that
 * has pytest installed. Empty: those tests skip.
 */
export function pytestPythons(): readonly string[] {
  if (withPytest !== null) {
    return withPytest;
  }
  const fromEnv = listed("WOULDFAIL_TEST_PYTEST_PYTHONS");
  const code = "import importlib.metadata as m; print(m.version('pytest'))";
  const picked: Found[] = [];
  for (const python of fromEnv.length > 0 ? fromEnv : testPythons()) {
    const f = inspect(python);
    if (f === null) {
      continue;
    }
    const pytest = spawnSync(python, ["-I", "-c", code], { encoding: "utf8", timeout: 10_000 });
    if (pytest.status === 0) {
      picked.push({ ...f, path: python, version: `${f.version}, pytest ${pytest.stdout.trim()}` });
    }
  }
  if (fromEnv.length > 0 && picked.length === 0) {
    throw new Error(
      `WOULDFAIL_TEST_PYTEST_PYTHONS is set, but none of it has pytest: ${fromEnv.join(", ")}`,
    );
  }
  announce(
    "pytest Python",
    fromEnv.length > 0 ? "WOULDFAIL_TEST_PYTEST_PYTHONS" : "WOULDFAIL_TEST_PYTHONS/PATH",
    picked,
  );
  withPytest = picked.map((f) => f.path);
  return withPytest;
}

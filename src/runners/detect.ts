/**
 * JS runner detection, entry points and version floors (02 §2.7, §2.9.1; PRD FR-07; NFR-08).
 *
 * A changed source file belongs to the nearest package at or above it that shows a runner
 * signal (a vitest or jest config file, `package.json#jest`, or the runner in its dependencies),
 * else to the repo root. Both runners signalled with `runner: auto` is WF-E207. The runner is
 * resolved from `node_modules` the way Node would, from the package dir upward, and its version is
 * read from its own `package.json`: vitest ≥ 3.0, jest ≥ 29.0, else WF-E304.
 */
import { WouldfailError } from "../core/errors.ts";
import { plugNPlay, plugNPlayMessage } from "../core/plug-n-play.ts";
import type { FsPort } from "../core/ports.ts";

export type JsRunner = "vitest" | "jest";

export const FLOORS: Readonly<Record<JsRunner, readonly [number, number]>> = {
  vitest: [3, 0],
  jest: [29, 0],
};

const CONFIG_FILES: Readonly<Record<JsRunner, readonly string[]>> = {
  vitest: [
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.cts",
    "vitest.config.js",
    "vitest.config.mjs",
    "vitest.config.cjs",
  ],
  jest: [
    "jest.config.ts",
    "jest.config.mts",
    "jest.config.cts",
    "jest.config.js",
    "jest.config.mjs",
    "jest.config.cjs",
    "jest.config.json",
  ],
};

export interface PackageSignals {
  readonly vitest: boolean;
  readonly jest: boolean;
  /** A config file (or the `jest` key) names the runner, as opposed to a dependency only. */
  readonly vitestConfig?: boolean;
  readonly jestConfig?: boolean;
}

function readJson(fs: FsPort, path: string): Record<string, unknown> | null {
  const bytes = fs.readFile(path);
  if (bytes === null || bytes.length > 4 * 1024 * 1024) {
    return null;
  }
  try {
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasDep(pkg: Record<string, unknown> | null, name: string): boolean {
  if (pkg === null) {
    return false;
  }
  return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some(
    (field) => {
      const deps = pkg[field];
      return deps !== null && typeof deps === "object" && Object.hasOwn(deps, name);
    },
  );
}

/** Runner signals in one directory (absolute). */
export function signalsIn(fs: FsPort, dir: string): PackageSignals {
  const pkg = readJson(fs, `${dir}/package.json`);
  const config = (runner: JsRunner) =>
    CONFIG_FILES[runner].some((name) => fs.lstat(`${dir}/${name}`) !== null);
  const vitestConfig = config("vitest");
  const jestConfig = config("jest") || (pkg !== null && "jest" in pkg);
  return {
    vitest: vitestConfig || hasDep(pkg, "vitest"),
    jest: jestConfig || hasDep(pkg, "jest"),
    vitestConfig,
    jestConfig,
  };
}

const parentOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

/** The package dir (repo-relative, `""` = root) that owns `file` for test running. */
export function packageOf(fs: FsPort, repo: string, file: string): string {
  let dir = parentOf(file);
  for (;;) {
    const abs = dir === "" ? repo : `${repo}/${dir}`;
    const signals = signalsIn(fs, abs);
    if (signals.vitest || signals.jest) {
      return dir;
    }
    if (dir === "") {
      return "";
    }
    dir = parentOf(dir);
  }
}

/**
 * Picks the runner for a package: the configured one, else the one signal. With both installed,
 * the one that has a config file wins (TC-SCP-018); both or neither configured is WF-E207.
 */
export function chooseRunner(
  signals: PackageSignals,
  configured: "auto" | "vitest" | "jest" | "pytest",
  pkgLabel: string,
): JsRunner | null {
  if (configured === "vitest" || configured === "jest") {
    return configured;
  }
  if (signals.vitest && signals.jest) {
    if (signals.vitestConfig === true && signals.jestConfig !== true) {
      return "vitest";
    }
    if (signals.jestConfig === true && signals.vitestConfig !== true) {
      return "jest";
    }
    throw new WouldfailError(
      "WF-E207",
      `both vitest and jest are set up for ${pkgLabel}; wouldfail cannot tell which runs the tests`,
      'set "runner" in wouldfail.config.json to "vitest" or "jest"',
    );
  }
  return signals.vitest ? "vitest" : signals.jest ? "jest" : null;
}

export interface ResolvedRunner {
  readonly runner: JsRunner;
  /** Absolute path of the runner's CLI entry. */
  readonly entry: string;
  readonly version: string;
}

const ENTRY: Readonly<Record<JsRunner, string>> = {
  vitest: "vitest.mjs",
  jest: "bin/jest.js",
};

export function parseVersion(text: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Finds `node_modules/<runner>` from `pkgDir` upward, the way Node resolves a bare import, and
 * checks the version floor. Missing → WF-E303; below the floor → WF-E304. The caller decides the
 * error class (R-PM4).
 */
export function resolveRunner(fs: FsPort, pkgDir: string, runner: JsRunner): ResolvedRunner {
  let dir = pkgDir;
  for (;;) {
    const base = `${dir}/node_modules/${runner}`;
    const pkg = readJson(fs, `${base}/package.json`);
    if (pkg !== null) {
      const real = fs.realpath(base) ?? base;
      const version = typeof pkg["version"] === "string" ? pkg["version"] : "0.0.0";
      const parsed = parseVersion(version) ?? [0, 0, 0];
      const [major, minor] = FLOORS[runner];
      if (parsed[0] < major || (parsed[0] === major && parsed[1] < minor)) {
        throw new WouldfailError(
          "WF-E304",
          `${runner} >=${major}.${minor} required, found ${version}`,
          `upgrade ${runner} to ${major}.${minor} or newer in the project's devDependencies`,
          { runner, version },
        );
      }
      const entry = `${real}/${ENTRY[runner]}`;
      if (fs.lstat(entry) === null) {
        throw new WouldfailError(
          "WF-E303",
          `${runner} ${version} is installed but its CLI entry is missing`,
          "reinstall the project's dependencies (`npm ci`)",
        );
      }
      return { runner, entry, version };
    }
    if (dir === "/" || dir === "") {
      break;
    }
    const up = dir.slice(0, dir.lastIndexOf("/")) || "/";
    if (up === dir) {
      break;
    }
    dir = up;
  }
  // WF-E333: a Plug'n'Play install has the runner, but not where Node or wouldfail can run it.
  // Up to the repository root only, so a user-level .yarnrc.yml above it is never read.
  for (let at = pkgDir; ; at = at.slice(0, at.lastIndexOf("/")) || "/") {
    const found = plugNPlay(fs, at);
    if (found !== null) {
      throw new WouldfailError("WF-E333", plugNPlayMessage(found), found.fix);
    }
    if (at === "/" || !at.includes("/") || fs.lstat(`${at}/.git`) !== null) {
      break;
    }
  }
  throw new WouldfailError(
    "WF-E303",
    `${runner} is set up for this project but is not installed`,
    "install the project's dependencies (`npm ci`) before running wouldfail",
  );
}

/** `node` from the child's PATH (02 §2.7), else this process's own binary. */
export function nodeFromPath(fs: FsPort, path: string | undefined, fallback: string): string {
  for (const dir of (path ?? "").split(":")) {
    if (dir.startsWith("/")) {
      const candidate = `${dir}/node`;
      const stat = fs.lstat(candidate);
      if (stat !== null && (stat.kind === "file" || stat.kind === "symlink")) {
        return candidate;
      }
    }
  }
  return fallback;
}

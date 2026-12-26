// Shared helpers for the quality scripts. Plain ESM + JSDoc so the scripts run without a build.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Absolute path of the repository root. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * True when the module at `metaUrl` is the process entry point.
 * @param {string} metaUrl
 */
export function isMain(metaUrl) {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(resolve(entry)).href === metaUrl;
}

/**
 * Runs git with a hardened, config-independent environment and returns stdout.
 * @param {readonly string[]} args
 * @param {string} [cwd]
 */
export function git(args, cwd = ROOT) {
  return execFileSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Tracked plus untracked-but-not-ignored files, repo-relative, sorted.
 * @param {string} [cwd]
 */
export function listRepoFiles(cwd = ROOT) {
  const out = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd);
  // A tracked file deleted in the working tree is still listed by --cached; skip it.
  return [...new Set(out.split("\0").filter((p) => p.length > 0))]
    .filter((p) => existsSync(join(cwd, p)))
    .sort();
}

/**
 * @param {string} path
 * @returns {unknown}
 */
export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Prints findings in a uniform shape and returns the exit code.
 * @param {string} name check name
 * @param {readonly string[]} problems one line each
 * @param {readonly string[]} [notes] informational lines printed on success too
 */
export function finish(name, problems, notes = []) {
  for (const note of notes) {
    console.log(`${name}: ${note}`);
  }
  if (problems.length === 0) {
    console.log(`${name}: ok`);
    return 0;
  }
  for (const problem of problems) {
    console.error(`${name}: FAIL ${problem}`);
  }
  console.error(`${name}: ${problems.length} problem(s)`);
  return 1;
}

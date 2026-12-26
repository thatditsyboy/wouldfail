// Quality gate Q6 / NFR-14 / TC-DOG-001: wouldfail checks its own pull requests in gate mode with
// failBelow 0.80. Runs the built CLI on <base>...HEAD, prints the PR comment body to stdout and
// writes the JSON report to build/dogfood.json, then exits with the CLI's exit code, so a weak
// self-check fails the job. Usage: node scripts/dogfood.mjs [base-ref] (default origin/main).
// Needs `npm run build` first. A run that cannot measure (exit 3) fails the job too.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isMain, ROOT } from "./lib/common.mjs";

export const DOGFOOD_FAIL_BELOW = "80";

/**
 * @param {string} base
 * @returns {string[]}
 */
export function dogfoodArgs(base) {
  return [
    join(ROOT, "bin", "wouldfail.cjs"),
    `${base}...HEAD`,
    "--mode",
    "gate",
    "--fail-below",
    DOGFOOD_FAIL_BELOW,
    "--format",
    "markdown",
    "--output",
    join(ROOT, "build", "dogfood.json"),
  ];
}

function main() {
  mkdirSync(join(ROOT, "build"), { recursive: true });
  const base = process.argv[2] ?? "origin/main";
  const result = spawnSync(process.execPath, dogfoodArgs(base), {
    cwd: ROOT,
    stdio: ["ignore", "inherit", "inherit"],
  });
  return result.status ?? 4;
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

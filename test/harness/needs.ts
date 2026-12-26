/**
 * QA C13 for the pinned test runners in `test/.deps`: a missing one skips its tests only off CI.
 * Under CI they run, and `need` fails each one by name, so a P0 row is never skipped silently.
 */
import { existsSync } from "node:fs";

export const skipWithout = (...paths: readonly string[]): boolean =>
  process.env["CI"] === undefined && !paths.every((path) => existsSync(path));

export function need(...paths: readonly string[]): void {
  const missing = paths.filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(`CI needs ${missing.join(", ")}: run \`node scripts/test-deps.mjs\``);
  }
}

// Fails unless exactly N tests whose full name contains TEXT ran and passed, read from a vitest JSON
// report. For CI steps that run with `-t`: a filtered run does not fail when a test was skipped, or
// when the filter matches nothing.
//   node scripts/check-ran.mjs <report.json> <N> <TEXT>
import { readFileSync } from "node:fs";
import { finish, isMain } from "./lib/common.mjs";

/**
 * @param {string} json
 * @param {number} wanted
 * @param {string} text
 * @returns {string[]}
 */
export function ranProblems(json, wanted, text) {
  const report = JSON.parse(json);
  /** @type {{ fullName: string, status: string }[]} */
  const all = report.testResults.flatMap(
    (/** @type {{ assertionResults: { fullName: string, status: string }[] }} */ file) =>
      file.assertionResults,
  );
  const mine = all.filter((t) => t.fullName.includes(text));
  const passed = mine.filter((t) => t.status === "passed").length;
  return mine.length === wanted && passed === wanted
    ? []
    : [`"${text}": expected ${wanted} passed, got ${passed} of ${mine.length}`];
}

if (isMain(import.meta.url)) {
  const [file = "", wanted = "", text = ""] = process.argv.slice(2);
  process.exitCode = finish(
    "check-ran",
    ranProblems(readFileSync(file, "utf8"), Number(wanted), text),
  );
}

// Quality gate Q13: a pull request that changes src/ or python/ must add a changeset.
//
//   node scripts/check-changeset.mjs --base origin/main
//
// Without --base there is no pull request to judge, so the script says so and exits 0.
import { parseArgs } from "node:util";
import { finish, git, isMain } from "./lib/common.mjs";

export const GUARDED_PREFIXES = Object.freeze(["src/", "python/"]);

/**
 * @param {readonly string[]} changed paths changed by the PR
 * @param {readonly string[]} added paths added by the PR
 * @returns {string[]}
 */
export function checkChangeset(changed, added) {
  const guarded = changed.filter((p) => GUARDED_PREFIXES.some((prefix) => p.startsWith(prefix)));
  if (guarded.length === 0) {
    return [];
  }
  const hasChangeset = added.some(
    (p) => p.startsWith(".changeset/") && p.endsWith(".md") && p !== ".changeset/README.md",
  );
  if (hasChangeset) {
    return [];
  }
  const sample = guarded.slice(0, 3).join(", ");
  return [`changes under src/ or python/ (${sample}) need a changeset: run \`npx changeset\``];
}

/**
 * @param {string} base
 * @param {string} filter git --diff-filter value
 */
function diffNames(base, filter) {
  const out = git(["diff", "--name-only", "-z", `--diff-filter=${filter}`, `${base}...HEAD`]);
  return out.split("\0").filter((p) => p.length > 0);
}

function main() {
  const { values } = parseArgs({ options: { base: { type: "string" } }, strict: true });
  if (values.base === undefined) {
    return finish("check-changeset", [], ["skipped: no --base given (runs on pull requests)"]);
  }
  const problems = checkChangeset(diffNames(values.base, "ACDMR"), diffNames(values.base, "A"));
  return finish("check-changeset", problems, [`compared HEAD with ${values.base}`]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

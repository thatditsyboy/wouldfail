// Quality gate Q13: conventional-commit subjects. PRs are squash-merged, so CI checks the PR title
// (passed through an environment variable, never interpolated into a shell command). Locally it
// checks commit subjects in a range, or every commit on HEAD.
//
//   node scripts/check-commits.mjs --title-env PR_TITLE
//   node scripts/check-commits.mjs --range origin/main..HEAD
//   node scripts/check-commits.mjs
import { parseArgs } from "node:util";
import { finish, git, isMain } from "./lib/common.mjs";

export const TYPES = Object.freeze([
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
]);

export const MAX_SUBJECT = 100;

// Commits already on main before the subject rule caught them. History is not rewritten once
// other branches have merged it, so these exact SHAs (and nothing else) are skipped.
export const KNOWN_EXCEPTIONS = Object.freeze(
  new Set(["90bfdc2fd5a5c3bb99ad99000ce8bc5295957ca0", "1588a73056502271e116da4b3e2e741c5e21ce58"]),
);
const PATTERN = new RegExp(`^(${TYPES.join("|")})(\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S`);

/**
 * Problems with one subject line (empty when valid).
 * @param {string} subject
 * @returns {string[]}
 */
export function checkSubject(subject) {
  const problems = [];
  if (!PATTERN.test(subject)) {
    problems.push(
      `"${subject}" is not a conventional commit ("type(scope): summary", types: ${TYPES.join(", ")})`,
    );
  }
  if (subject.length > MAX_SUBJECT) {
    problems.push(`"${subject.slice(0, 40)}…" is longer than ${MAX_SUBJECT} characters`);
  }
  if (/\.\s*$/.test(subject)) {
    problems.push(`"${subject}" ends with a period`);
  }
  return problems;
}

/**
 * Subjects of non-merge commits in a range (or all of HEAD).
 * @param {string | undefined} range
 * @returns {string[]}
 */
function subjects(range) {
  try {
    const out = git(["log", "--no-merges", "--format=%H %s", ...(range ? [range] : ["HEAD"])]);
    return out
      .split("\n")
      .filter((line) => line.length > 0)
      .filter((line) => !KNOWN_EXCEPTIONS.has(line.slice(0, 40)))
      .map((line) => line.slice(41));
  } catch {
    return []; // no commits yet
  }
}

function main() {
  const { values } = parseArgs({
    options: { "title-env": { type: "string" }, range: { type: "string" } },
    strict: true,
  });
  const titleEnv = values["title-env"];
  if (titleEnv !== undefined) {
    const title = process.env[titleEnv] ?? "";
    return finish("check-commits", checkSubject(title), [`checked PR title from $${titleEnv}`]);
  }
  const list = subjects(values.range);
  const problems = list.flatMap(checkSubject);
  return finish("check-commits", problems, [`checked ${list.length} commit subject(s)`]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

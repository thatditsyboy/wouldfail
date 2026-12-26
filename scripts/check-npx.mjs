// npx commands we print or document must reach wouldfail with their flags. When npx has an option
// of its own before the package (`npx --no`, `npx -y`), npm 10 and 11 read the flags that follow
// the package as npm's own: with `npx --no wouldfail` and then `--format agent`, npm takes
// `--format` (it expands it to `--format-package-lock`) and wouldfail sees `agent` as a git ref
// (WF-E302). `--` before the package stops that: `npx --no -- wouldfail --format agent`.
//
//   node scripts/check-npx.mjs
//
// Scans every tracked or new file (docs, README, the Skill, the Claude plugin, AGENTS.md, launch
// copy, init's embedded text, reporter output, tests and fixtures), except plan/, study/,
// bench/results/ (recorded output), PLAN.md and STATUS.md.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, listRepoFiles, ROOT } from "./lib/common.mjs";

const SKIPPED = /^(plan\/|study\/|bench\/results\/|PLAN\.md$|STATUS\.md$)/;
const BINARY = /\.(png|gif|jpe?g|ico|tgz|gz|zip|woff2?|pdf|cast)$/i;

/**
 * An npx command with npx options before the package and a flag after it, with no `--` between.
 * The package may be quoted and carry a version (`"wouldfail@$ver"`).
 */
const UNSAFE = /npx((?:\s+-[-a-zA-Z]+)+)\s+("?wouldfail(?:@[^\s"`']+)?"?)\s+-/g;

/**
 * @param {string} text
 * @returns {number[]} 1-based line numbers of unsafe npx commands
 */
export function unsafeNpxLines(text) {
  const lines = [];
  for (const match of text.matchAll(UNSAFE)) {
    const options = (match[1] ?? "").trim().split(/\s+/);
    if (options.includes("--")) {
      continue;
    }
    lines.push(text.slice(0, match.index).split("\n").length);
  }
  return lines;
}

/**
 * @param {string} root
 * @param {readonly string[]} files repo-relative
 * @returns {string[]} problems
 */
export function checkNpx(root, files) {
  const problems = [];
  for (const file of files) {
    if (SKIPPED.test(file) || BINARY.test(file)) {
      continue;
    }
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const line of unsafeNpxLines(text)) {
      problems.push(
        `${file}:${line}: npx options before wouldfail and a flag after it: put \`--\` before the package (npx --no -- wouldfail ...), or npm reads the flag as its own`,
      );
    }
  }
  return problems;
}

if (isMain(import.meta.url)) {
  const files = listRepoFiles(ROOT);
  process.exitCode = finish("check-npx", checkNpx(ROOT, files), [`scanned ${files.length} files`]);
}

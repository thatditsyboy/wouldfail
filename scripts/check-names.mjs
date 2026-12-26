// Quality gate Q21 / M-24 / TC-REL-025: the old working name may appear only as the competitor's
// repo slug ("tejgokani/" immediately before it). plan/ is excluded as planning history, as
// TC-REL-025 specifies. Any other line (the name history in PLAN.md, the bench harness lines that
// install and run the competitor's own binary) must be allowlisted by the SHA-256 of its trimmed
// text in scripts/check-names.allow.json, so new or edited occurrences always fail.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, listRepoFiles, ROOT, readJson } from "./lib/common.mjs";

// Assembled so this file does not itself contain the word.
export const OLD_NAME = ["bite", "check"].join("");
export const COMPETITOR_OWNER = "tejgokani";
export const EXCLUDED_PREFIXES = Object.freeze(["plan/"]);
export const ALLOW_FILE = "scripts/check-names.allow.json";

/**
 * @typedef {{ file: string, sha256: string, reason: string }} AllowEntry
 * @typedef {{ file: string, line: number, text: string }} Finding
 */

/** @param {string} text */
export function lineHash(text) {
  return createHash("sha256").update(text.trim(), "utf8").digest("hex");
}

/**
 * Occurrences of the old name in one line that are not the competitor slug.
 * @param {string} line
 * @returns {number}
 */
export function badOccurrences(line) {
  const lower = line.toLowerCase();
  const prefix = `${COMPETITOR_OWNER}/`;
  let count = 0;
  for (let at = lower.indexOf(OLD_NAME); at !== -1; at = lower.indexOf(OLD_NAME, at + 1)) {
    if (lower.slice(Math.max(0, at - prefix.length), at) !== prefix) {
      count++;
    }
  }
  return count;
}

/**
 * @param {string} file repo-relative path
 * @param {string} content file text
 * @param {readonly AllowEntry[]} allow
 * @returns {Finding[]}
 */
export function scanText(file, content, allow) {
  const findings = [];
  if (badOccurrences(file) > 0) {
    findings.push({ file, line: 0, text: "(file path)" });
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? "";
    if (badOccurrences(text) === 0) {
      continue;
    }
    const hash = lineHash(text);
    if (!allow.some((entry) => entry.file === file && entry.sha256 === hash)) {
      findings.push({ file, line: i + 1, text: text.trim().slice(0, 120) });
    }
  }
  return findings;
}

/** @param {string} file */
export function isExcluded(file) {
  return file === ALLOW_FILE || EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function main() {
  const allow = /** @type {AllowEntry[]} */ (readJson(join(ROOT, ALLOW_FILE)));
  const problems = [];
  let scanned = 0;
  for (const file of listRepoFiles()) {
    if (isExcluded(file)) {
      continue;
    }
    const path = join(ROOT, file);
    // A symlink is stored by git as its target path, so that is what gets scanned (and a linked
    // directory, such as a node_modules link in a worktree, is never read as a file).
    const bytes = lstatSync(path).isSymbolicLink()
      ? Buffer.from(readlinkSync(path), "utf8")
      : readFileSync(path);
    if (bytes.subarray(0, 8192).includes(0)) {
      continue; // binary
    }
    scanned++;
    for (const finding of scanText(file, bytes.toString("utf8"), allow)) {
      problems.push(
        `${finding.file}:${finding.line}: old name outside "${COMPETITOR_OWNER}/…": ${finding.text}`,
      );
    }
  }
  return finish("check-names", problems, [
    `scanned ${scanned} files (excluded: ${EXCLUDED_PREFIXES.join(", ")}; ${allow.length} allowlisted lines)`,
  ]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

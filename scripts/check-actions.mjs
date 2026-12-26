// Workflow hygiene, REL-10 / REL-12, the local half of the CI `security` job (zizmor and actionlint
// run there). For every .github/workflows/*.yml and templates/**/*.yml file:
// - every remote `uses:` is pinned to a 40-hex commit SHA and carries a `# vX.Y.Z` comment
//   (`docker://` refs need an @sha256 digest; local `./` refs are fine);
// - top-level `permissions` is exactly `{}`;
// - every job declares its own `permissions`;
// - no job grants `write-all` / `read-all`, or any write scope missing from WRITE_ALLOWLIST;
// - every pinned `uses: owner/repo@<sha> # vX.Y.Z` in .github/workflows has a matching entry in
//   the workflow lockfile .github/workflows/actions.lock (REL-10), with the same tag and commit,
//   and the lockfile lists nothing the workflows no longer use. `scripts/lock-actions.mjs`
//   regenerates the lockfile and verifies it online with `gh actions-lock`.
//
// The parser is line based and only understands the style our own workflows use. Known limits:
// no YAML anchors, aliases or merge keys; no multi-document files; flow mappings (`{ a: b }`) must
// fit on one line; keys are unquoted; a `uses:` or `permissions:` written as a quoted key or
// produced by an expression is not seen. Block scalars (`run: |`) are skipped, so shell text that
// mentions `uses:` is not misread. Anything the parser cannot follow should be rewritten in the
// plain style rather than taught to the parser.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { finish, isMain, listRepoFiles, ROOT } from "./lib/common.mjs";

/**
 * Write scopes a job may hold, per workflow file, as "job:scope". Adding an entry needs a review
 * note explaining why the job cannot work with less. ci.yml is read-only by design.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const WRITE_ALLOWLIST = Object.freeze({
  ".github/workflows/ci.yml": [],
  // PLAN §4.3 / §3.6.29 P9-R1: the release job creates the release and its attestation; the
  // publish job only needs OIDC for npm. Neither runs repository code with these scopes.
  ".github/workflows/release.yml": [
    "release:contents",
    "release:id-token",
    "release:attestations",
    "publish:id-token",
  ],
  ".github/workflows/scorecard.yml": ["analysis:security-events", "analysis:id-token"],
  ".github/workflows/codeql.yml": ["analyze:security-events"],
  // Template A: the report job posts the sticky comment (SEC-01: it never checks out or runs code).
  "templates/wouldfail.yml": ["report:pull-requests"],
  // Template C: the badge job commits to the wouldfail-data branch through the API (SEC-50).
  "templates/wouldfail-badge.yml": ["badge:contents"],
  // The action repo (PLAN §4.3): each repo writes only to itself with its own token, no secrets.
  "action-repo/.github/workflows/release.yml": [
    "release:contents",
    "release:id-token",
    "release:attestations",
    "move-v0:contents",
  ],
  "action-repo/.github/workflows/verify.yml": [],
  "action-repo/.github/workflows/scorecard.yml": ["analysis:security-events", "analysis:id-token"],
});

/**
 * The one pin a template may leave unfilled until release (REL-12): our own action, whose release
 * commit `init` fills from the build. `--release` refuses it (TC-REL-012).
 */
export const ACTION_PLACEHOLDER = "thatditsyboy/wouldfail-action@<SHA>";
const PLACEHOLDER_COMMENT = "v<VERSION>";

const WORKFLOW_FILE = /^(?:(?:action-repo\/)?\.github\/workflows\/[^/]+|templates\/.+)\.ya?ml$/;
const SHA_PIN = /^[^@\s]+@[0-9a-f]{40}$/;
const DOCKER_PIN = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
const VERSION_COMMENT = /^v\d+(?:\.\d+){0,2}\b/;
const BLOCK_SCALAR = /:\s*[|>][-+0-9]*\s*(?:#.*)?$/;

/**
 * @typedef {{ indent: number, text: string, line: number }} Line
 * @typedef {{ name: string, line: number, permissions: Line | undefined, children: Line[] }} Job
 */

/** @param {string} path */
export function isWorkflowFile(path) {
  return WORKFLOW_FILE.test(path);
}

/**
 * Meaningful lines (no blanks, no full-line comments, no block-scalar bodies), with indentation.
 * @param {string} content
 * @returns {Line[]}
 */
export function significantLines(content) {
  /** @type {Line[]} */
  const out = [];
  let scalarIndent = -1;
  const raw = content.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const full = raw[i] ?? "";
    const text = full.trim();
    const indent = full.length - full.trimStart().length;
    if (text.length === 0 || text.startsWith("#")) {
      continue;
    }
    if (scalarIndent >= 0 && indent > scalarIndent) {
      continue;
    }
    scalarIndent = BLOCK_SCALAR.test(text) ? indent : -1;
    out.push({ indent, text, line: i + 1 });
  }
  return out;
}

/**
 * Splits `value # comment` into its parts, ignoring `#` inside quotes.
 * @param {string} text
 * @returns {{ value: string, comment: string }}
 */
export function splitComment(text) {
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== "") {
      quote = ch === quote ? "" : quote;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) {
      return { value: text.slice(0, i).trim(), comment: text.slice(i + 1).trim() };
    }
  }
  return { value: text.trim(), comment: "" };
}

/** @param {string} value */
function unquote(value) {
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

/**
 * Problems with one `uses:` reference.
 * @param {string} where
 * @param {string} rest text after `uses:`
 * @param {{ placeholder?: boolean }} [options] accept the unfilled action pin (templates only)
 * @returns {string[]}
 */
export function checkUses(where, rest, options = {}) {
  const { value, comment } = splitComment(rest);
  const ref = unquote(value);
  if (ref.startsWith("./")) {
    return [];
  }
  if (ref === ACTION_PLACEHOLDER && options.placeholder === true) {
    return comment === PLACEHOLDER_COMMENT
      ? []
      : [`${where}: ${ref} needs the "# ${PLACEHOLDER_COMMENT}" comment init fills`];
  }
  if (ref.startsWith("docker://")) {
    return DOCKER_PIN.test(ref) ? [] : [`${where}: ${ref} must be pinned by @sha256 digest`];
  }
  if (!SHA_PIN.test(ref)) {
    return [`${where}: ${ref} must be pinned to a full 40-character commit SHA (REL-10)`];
  }
  if (!VERSION_COMMENT.test(comment)) {
    return [`${where}: ${ref} needs a "# vX.Y.Z" version comment (REL-10)`];
  }
  return [];
}

/**
 * Scopes granted by a `permissions` key: "write-all", "read-all", "{}" or "scope:level" entries.
 * @param {Line} key the `permissions:` line
 * @param {readonly Line[]} lines all significant lines
 * @param {number} at index of `key` in `lines`
 * @returns {string[]}
 */
export function grantedScopes(key, lines, at) {
  const inline = splitComment(key.text.replace(/^permissions:/, "")).value;
  if (inline === "{}") {
    return [];
  }
  if (inline.startsWith("{")) {
    return inline
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((pair) => pair.split(":").map((part) => unquote(part.trim())))
      .filter(([scope]) => scope !== undefined && scope.length > 0)
      .map(([scope, level]) => `${scope}:${level ?? ""}`);
  }
  if (inline.length > 0) {
    return [unquote(inline)];
  }
  const scopes = [];
  for (let i = at + 1; i < lines.length; i++) {
    const line = /** @type {Line} */ (lines[i]);
    if (line.indent <= key.indent) {
      break;
    }
    const [scope, level] = splitComment(line.text)
      .value.split(":")
      .map((part) => unquote(part.trim()));
    scopes.push(`${scope}:${level ?? ""}`);
  }
  return scopes;
}

/**
 * Jobs under the top-level `jobs:` key, with their direct `permissions:` line if any.
 * @param {readonly Line[]} lines
 * @returns {{ jobs: Job[], indexOf: Map<Line, number> }}
 */
export function findJobs(lines) {
  const indexOf = new Map(lines.map((line, i) => [line, i]));
  const start = lines.findIndex((l) => l.indent === 0 && /^jobs:\s*(?:#.*)?$/.test(l.text));
  /** @type {Job[]} */
  const jobs = [];
  if (start === -1) {
    return { jobs, indexOf };
  }
  const jobIndent = lines[start + 1]?.indent ?? 0;
  for (let i = start + 1; i < lines.length; i++) {
    const line = /** @type {Line} */ (lines[i]);
    if (line.indent === 0) {
      break;
    }
    if (line.indent === jobIndent) {
      jobs.push({
        name: line.text.replace(/:.*$/, ""),
        line: line.line,
        permissions: undefined,
        children: [],
      });
    } else {
      jobs.at(-1)?.children.push(line);
    }
  }
  for (const job of jobs) {
    const propIndent = job.children[0]?.indent;
    job.permissions = job.children.find(
      (l) => l.indent === propIndent && /^permissions:/.test(l.text),
    );
  }
  return { jobs, indexOf };
}

/**
 * @param {string} where
 * @param {string} job
 * @param {readonly string[]} scopes
 * @param {readonly string[]} allowed "job:scope" entries
 */
function checkScopes(where, job, scopes, allowed) {
  const problems = [];
  for (const scope of scopes) {
    if (scope === "write-all" || scope === "read-all") {
      problems.push(`${where}: job "${job}" must not grant ${scope}; list scopes explicitly`);
      continue;
    }
    const [name, level] = scope.split(":");
    if (level === "write" && !allowed.includes(`${job}:${name}`)) {
      problems.push(
        `${where}: job "${job}" grants ${name}: write, which is not in WRITE_ALLOWLIST for this file`,
      );
    } else if (level !== "write" && level !== "read" && level !== "none") {
      problems.push(`${where}: job "${job}" has an unreadable permission "${scope}"`);
    }
  }
  return problems;
}

/**
 * Every problem in one workflow file.
 * @param {string} file repo-relative path
 * @param {string} content
 * @param {Readonly<Record<string, readonly string[]>>} [allowlist]
 * @param {{ release?: boolean }} [options] `release`: templates must have every pin filled
 * @returns {string[]}
 */
export function checkWorkflow(file, content, allowlist = WRITE_ALLOWLIST, options = {}) {
  const lines = significantLines(content);
  const problems = [];
  const placeholder = file.startsWith("templates/") && options.release !== true;
  for (const line of lines) {
    const uses = /^(?:-\s+)?uses:\s*(.*)$/.exec(line.text);
    if (uses !== null) {
      problems.push(...checkUses(`${file}:${line.line}`, uses[1] ?? "", { placeholder }));
    }
  }
  const top = lines.find((l) => l.indent === 0 && /^permissions:/.test(l.text));
  if (top === undefined) {
    problems.push(`${file}: top-level "permissions: {}" is missing (REL-12)`);
  } else if (splitComment(top.text.replace(/^permissions:/, "")).value !== "{}") {
    problems.push(`${file}:${top.line}: top-level permissions must be exactly {} (REL-12)`);
  }
  const { jobs, indexOf } = findJobs(lines);
  const allowed = allowlist[file] ?? [];
  for (const job of jobs) {
    if (job.permissions === undefined) {
      problems.push(`${file}:${job.line}: job "${job.name}" needs an explicit permissions block`);
      continue;
    }
    const scopes = grantedScopes(job.permissions, lines, indexOf.get(job.permissions) ?? 0);
    problems.push(...checkScopes(`${file}:${job.permissions.line}`, job.name, scopes, allowed));
  }
  return problems;
}

export const LOCKFILE = ".github/workflows/actions.lock";

/**
 * Locked dependencies from `actions.lock`: "owner/repo@vX.Y.Z" → commit SHA, per workflow.
 * @param {string} text
 * @returns {{ deps: Map<string, string>, workflows: Map<string, string[]> }}
 */
export function parseLockfile(text) {
  /** @type {Map<string, string>} */
  const deps = new Map();
  /** @type {Map<string, string[]>} */
  const workflows = new Map();
  let section = "";
  let current = "";
  for (const raw of text.split(/\r?\n/)) {
    const top = /^(\w+):/.exec(raw);
    if (top !== null) {
      section = top[1] ?? "";
      continue;
    }
    const key = /^ {4}'([^']+)':\s*$/.exec(raw);
    if (key !== null) {
      current = key[1] ?? "";
      if (section === "workflows") {
        workflows.set(current, []);
      }
      continue;
    }
    const item = /^ {8}- '([^']+)'$/.exec(raw);
    if (item !== null && section === "workflows") {
      workflows.get(current)?.push(item[1] ?? "");
    }
    const commit = /^ {8}commit: 'sha1-([0-9a-f]{40})'$/.exec(raw);
    if (commit !== null && section === "dependencies") {
      deps.set(current, commit[1] ?? "");
    }
  }
  return { deps, workflows };
}

/**
 * Pinned remote `uses:` in one workflow as "owner/repo@vX.Y.Z" → SHA.
 * @param {string} content
 * @returns {Map<string, string>}
 */
export function pinnedUses(content) {
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const line of significantLines(content)) {
    const uses = /^(?:-\s+)?uses:\s*(.*)$/.exec(line.text);
    if (uses === null) {
      continue;
    }
    const { value, comment } = splitComment(uses[1] ?? "");
    const ref = unquote(value);
    const version = /^(v\d+(?:\.\d+){0,2})\b/.exec(comment)?.[1];
    if (SHA_PIN.test(ref) && version !== undefined) {
      const [name = "", sha = ""] = ref.split("@");
      // `gh actions-lock` locks `owner/repo/sub/path` actions under `owner/repo`.
      out.set(`${name.split("/").slice(0, 2).join("/")}@${version}`, sha);
    }
  }
  return out;
}

/**
 * Lockfile coverage (REL-10): every pinned action is locked at the same commit, and nothing stale.
 * @param {Readonly<Record<string, string>>} workflows path → content (.github/workflows only)
 * @param {string | null} lockText
 * @returns {string[]}
 */
export function checkLockfile(workflows, lockText) {
  if (Object.keys(workflows).length === 0) {
    return [];
  }
  if (lockText === null) {
    return [`${LOCKFILE} is missing; run \`node scripts/lock-actions.mjs\` (REL-10)`];
  }
  const lock = parseLockfile(lockText);
  const problems = [];
  for (const [file, content] of Object.entries(workflows)) {
    const used = pinnedUses(content);
    const listed = new Set(lock.workflows.get(file) ?? []);
    for (const [dep, sha] of used) {
      if (lock.deps.get(dep) !== sha || !listed.has(dep)) {
        problems.push(
          `${file}: ${dep} (${sha.slice(0, 12)}) is not locked at that commit in ${LOCKFILE} (REL-10)`,
        );
      }
    }
    for (const dep of listed) {
      if (!used.has(dep)) {
        problems.push(`${LOCKFILE}: ${dep} is locked for ${file} but no longer used there`);
      }
    }
  }
  return problems;
}

function main() {
  const release = process.argv.includes("--release");
  const files = listRepoFiles().filter(isWorkflowFile);
  const problems = [];
  /** @type {Record<string, string>} */
  const workflows = {};
  /** @type {Record<string, string>} */
  const actionRepo = {};
  for (const file of files) {
    const content = readFileSync(join(ROOT, file), "utf8");
    problems.push(...checkWorkflow(file, content, WRITE_ALLOWLIST, { release }));
    if (file.startsWith(".github/workflows/")) {
      workflows[file] = content;
    } else if (file.startsWith("action-repo/.github/workflows/")) {
      actionRepo[file.slice("action-repo/".length)] = content;
    }
  }
  /** @param {string} path */
  const readLock = (path) => {
    try {
      return readFileSync(join(ROOT, path), "utf8");
    } catch {
      return null;
    }
  };
  problems.push(
    ...checkLockfile(actionRepo, readLock(`action-repo/${LOCKFILE}`)).map(
      (p) => `action-repo/${p}`,
    ),
  );
  let lockText = null;
  try {
    lockText = readFileSync(join(ROOT, LOCKFILE), "utf8");
  } catch {
    lockText = null;
  }
  problems.push(...checkLockfile(workflows, lockText));
  return finish("check-actions", problems, [`checked ${files.length} workflow file(s)`]);
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

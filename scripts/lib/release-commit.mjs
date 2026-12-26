// The wouldfail-action release commit (PLAN §4.3): an orphan commit whose SHA is a pure function of
// the release tree and the main-repo tag date. Computed twice: with git plumbing in a bare repo
// (the objects the release job pushes) and in plain JS as a cross-check.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { tempDir } from "./release-tree.mjs";

/** @typedef {import("./release-tree.mjs").Tree} Tree */

/** The identity GitHub shows for commits made with a workflow's GITHUB_TOKEN. */
export const RELEASE_IDENTITY = Object.freeze({
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
});

const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const REQUIRED = ["action.yml", "LICENSE", "dist/index.mjs", "dist/package.json"];

/**
 * Git's raw date (`<epoch> +0000`) for an ISO 8601 timestamp with an explicit zone.
 * @param {string} iso
 */
export function gitDate(iso) {
  const ms = Date.parse(iso);
  if (!/(?:Z|[+-]\d\d:?\d\d)$/.test(iso) || Number.isNaN(ms)) {
    throw new Error(`--date needs an ISO 8601 timestamp with a zone, got "${iso}"`);
  }
  return `${Math.floor(ms / 1000)} +0000`;
}

/**
 * The version a release tree is for, from dist/package.json.
 * @param {Tree} tree
 */
export function treeVersion(tree) {
  for (const path of REQUIRED) {
    if (!tree.has(path)) {
      throw new Error(`release tree is missing ${path}`);
    }
  }
  const { version } = /** @type {{ version?: unknown }} */ (
    JSON.parse(String(tree.get("dist/package.json")))
  );
  if (typeof version !== "string" || !RELEASE_VERSION.test(version)) {
    throw new Error("dist/package.json has no release version");
  }
  return version;
}

/**
 * Nested directory listing: name → bytes (file) or a nested listing (directory).
 * @typedef {Map<string, Buffer | Dir>} Dir
 * @param {Tree} tree
 * @returns {Dir}
 */
function nest(tree) {
  /** @type {Dir} */
  const top = new Map();
  for (const [path, data] of tree) {
    const parts = path.split("/");
    const name = /** @type {string} */ (parts.pop());
    let dir = top;
    for (const part of parts) {
      const next = dir.get(part) ?? new Map();
      if (Buffer.isBuffer(next)) {
        throw new Error(`${path}: a file is in the way`);
      }
      dir.set(part, next);
      dir = next;
    }
    dir.set(name, data);
  }
  return top;
}

/**
 * The release commit's raw text after the tree line, shared by both SHA computations.
 * @param {string} date git raw date
 * @param {string} version
 */
function commitBody(date, version) {
  const who = `${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}> ${date}`;
  return `author ${who}\ncommitter ${who}\n\nv${version}\n`;
}

/**
 * Independent computation of the commit SHA in plain JS (git's object format, SHA-1), used to
 * cross-check `gitCommitSha`.
 * @param {Tree} tree
 * @param {string} isoDate
 */
export function pureCommitSha(tree, isoDate) {
  const version = treeVersion(tree);
  /** @param {string} type @param {Buffer} body */
  const hash = (type, body) =>
    createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest();
  /** @param {Dir} dir @returns {Buffer} */
  const treeHash = (dir) => {
    const entries = [...dir].map(([name, v]) =>
      Buffer.isBuffer(v)
        ? { key: name, head: `100644 ${name}`, id: hash("blob", v) }
        : { key: `${name}/`, head: `40000 ${name}`, id: treeHash(v) },
    );
    entries.sort((x, y) => Buffer.compare(Buffer.from(x.key), Buffer.from(y.key)));
    return hash("tree", Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.head}\0`), e.id])));
  };
  const root = treeHash(nest(tree)).toString("hex");
  return hash(
    "commit",
    Buffer.from(`tree ${root}\n${commitBody(gitDate(isoDate), version)}`),
  ).toString("hex");
}

/**
 * Environment for the plumbing: nothing from the user's git config or environment leaks in.
 * @param {string} gitDir
 * @param {string} date
 */
function plumbingEnv(gitDir, date) {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: gitDir,
    LC_ALL: "C",
    TZ: "UTC",
    GIT_DIR: gitDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_AUTHOR_NAME: RELEASE_IDENTITY.name,
    GIT_AUTHOR_EMAIL: RELEASE_IDENTITY.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: RELEASE_IDENTITY.name,
    GIT_COMMITTER_EMAIL: RELEASE_IDENTITY.email,
    GIT_COMMITTER_DATE: date,
  };
}

/**
 * The release commit made with git plumbing (`hash-object -w`, `mktree`, `commit-tree`) in
 * `gitDir` (a bare repo, created if missing) or in a throwaway one.
 * @param {{ tree: Tree, date: string, gitDir?: string }} input
 * @returns {string} 40-hex SHA
 */
export function gitCommitSha({ tree, date, gitDir }) {
  const version = treeVersion(tree);
  const dir = gitDir ?? join(tempDir("wf-action-commit-"), "repo.git");
  const env = plumbingEnv(dir, gitDate(date));
  /** @param {string[]} args @param {string | Buffer} [input] */
  const run = (args, input = "") =>
    execFileSync("git", ["-c", "core.quotepath=off", ...args], {
      env,
      input,
      encoding: "utf8",
    }).trim();
  try {
    if (!existsSync(join(dir, "HEAD"))) {
      execFileSync("git", ["init", "-q", "--bare", "--object-format=sha1", dir], { env });
    }
    /** @param {Dir} listing @returns {string} */
    const mktree = (listing) => {
      const lines = [...listing].map(([name, v]) =>
        Buffer.isBuffer(v)
          ? `100644 blob ${run(["hash-object", "-w", "--no-filters", "--stdin"], v)}\t${name}`
          : `040000 tree ${mktree(v)}\t${name}`,
      );
      return run(["mktree"], `${lines.join("\n")}\n`);
    };
    const root = mktree(nest(tree));
    return run([
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      "--no-gpg-sign",
      root,
      "-m",
      `v${version}`,
    ]);
  } finally {
    if (gitDir === undefined) {
      rmSync(dirname(dir), { recursive: true, force: true });
    }
  }
}

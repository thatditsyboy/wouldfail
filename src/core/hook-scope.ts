/**
 * What the hook needs from git before it decides whether to load the engine (PLAN §3.6.3 hook
 * fast path, premortem M12): the repository, the base (R-WD2, R-WD5), the changed set and the
 * diff fingerprint. Same import rights as core/pipeline.ts, but it imports only the hardened git
 * layer, so `dist/hook.mjs` stays small and never loads the engine.
 *
 * M12 rules:
 * - the changed set is every changed path of any role: the tracked diff against the base (both
 *   sides of a rename) plus untracked files listed with `.gitignore` only (M18);
 * - git runs with every filter driver emptied, and file content is hashed here from the raw
 *   bytes, so a clean filter cannot freeze a hash (`--no-filters` semantics);
 * - the fingerprint covers every changed path, the base commit (and so the base policy and the
 *   base `.gitattributes`) and the wouldfail version;
 * - only an empty or documentation-only changed set may be allowed without the engine.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import {
  type ConfigReader,
  EXECUTABLE_CONFIGS,
  JSON_CONFIG,
  PYPROJECT,
} from "../config/discover.ts";
import { resolveConfig } from "../config/policy.ts";
import { lsTree, readBlobs } from "../git/blobs.ts";
import { createGit, filterOverrides, type Git, spawnSyncPort } from "../git/exec.ts";
import { mergeBase, type RepoInfo } from "../git/range.ts";
import { type Advisory, advisoryOf, WouldfailError } from "./errors.ts";
import type { Logger } from "./log.ts";
import { isSafeRepoPath, joinRepo } from "./paths.ts";
import type { FsPort, ProcPort } from "./ports.ts";

export interface HookGit {
  readonly repo: RepoInfo;
  readonly git: Git;
}

/**
 * The repository at `cwd`, with git hardened for hook mode and every filter driver emptied.
 * Null when `cwd` is not inside a git work tree with a commit (03 §1.1: allow).
 */
export interface HookRepoDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  readonly fs: FsPort;
  readonly proc?: ProcPort;
}

/** What the hook finds at `cwd` (03 §1.1, review m3, P8-W4). */
export type HookRepoProbe =
  /** not inside a work tree: nothing to check */
  | { readonly kind: "none" }
  /** a work tree whose HEAD has no commit; `staged` when the index already holds files */
  | { readonly kind: "unborn"; readonly gitDir: string; readonly staged: boolean }
  /** a repository; `filterError` when its filter drivers cannot be disabled safely (WF-E309) */
  | { readonly kind: "repo"; readonly hook: HookGit; readonly filterError: WouldfailError | null };

export function probeHookRepo(cwd: string, deps: HookRepoDeps): HookRepoProbe {
  const options = {
    context: "hook" as const,
    logger: deps.logger,
    parentEnv: deps.env,
    ...(deps.proc === undefined ? {} : { proc: deps.proc }),
  };
  const probe = createGit({ ...options, cwd });
  // One spawn for what inspectRepo needs (BT-12): top level, git dir, shallow file, HEAD.
  const top = probe.run([
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-path",
    "shallow",
    "HEAD^{commit}",
  ]);
  const [root = "", gitDir = "", shallowPath = "", headSha = ""] = top.stdout
    .toString("utf8")
    .split("\n");
  if (top.status !== 0 || !root.startsWith("/") || !/^[0-9a-f]{40,64}$/.test(headSha)) {
    return unbornOrNone(probe);
  }
  const shallowFile = shallowPath.startsWith("/") ? shallowPath : `${cwd}/${shallowPath}`;
  const listed = deps.fs.readFile(shallowFile)?.toString("utf8") ?? "";
  const repo: RepoInfo = {
    root,
    gitDir,
    headSha,
    shallowCommits: new Set(listed.split("\n").filter((l) => /^[0-9a-f]{40,64}$/.test(l))),
  };
  const plain = createGit({ ...options, cwd: repo.root });
  try {
    const git = createGit({ ...options, cwd: repo.root, extraConfig: filterOverrides(plain) });
    return { kind: "repo", hook: { repo, git }, filterError: null };
  } catch (error: unknown) {
    if (error instanceof WouldfailError) {
      // The plain git is used for nothing that reads file content (P8-W4).
      return { kind: "repo", hook: { repo, git: plain }, filterError: error };
    }
    throw error;
  }
}

/** Review m3: a work tree with no commit yet, and whether its index already holds files. */
function unbornOrNone(probe: Git): HookRepoProbe {
  const where = probe.run(["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  const [root = "", gitDir = ""] = where.stdout.toString("utf8").split("\n");
  if (where.status !== 0 || !root.startsWith("/") || !gitDir.startsWith("/")) {
    return { kind: "none" };
  }
  const index = createGitAt(probe, root).run(["ls-files", "-z", "--cached"]);
  return { kind: "unborn", gitDir, staged: index.status === 0 && index.stdout.length > 0 };
}

function createGitAt(probe: Git, root: string): Git {
  return { ...probe, cwd: root, run: (args, o) => probe.run(["-C", root, ...args], o) };
}

/** The repository at `cwd` (null when there is none or HEAD has no commit). */
export function openHookRepo(cwd: string, deps: HookRepoDeps): HookGit | null {
  const found = probeHookRepo(cwd, deps);
  if (found.kind !== "repo") {
    return null;
  }
  if (found.filterError !== null) {
    throw found.filterError;
  }
  return found.hook;
}

export interface HookBase {
  /** The default branch the base came from: `origin/main`, or a local `main` (R-WD5). */
  readonly defaultBranch: string;
  /** True when no remote-tracking default ref exists and a local branch was used (WF-W207). */
  readonly local: boolean;
  /** merge-base(default branch, HEAD). */
  readonly base: string;
}

/**
 * R-WD2: the base comes only from the default branch, remote-tracking refs first; WF-E208 when
 * there is none, WF-E311 when there is no usable merge base. Env cannot steer it (hardened git).
 */
export function resolveHookBase(hook: HookGit): HookBase {
  const branch = defaultBranch(hook.git);
  if (branch === null) {
    throw new WouldfailError(
      "WF-E208",
      "no default branch: none of origin/HEAD, origin/main, origin/master, main, master exists",
    );
  }
  const { headSha, shallowCommits } = hook.repo;
  return {
    defaultBranch: branch.name,
    local: branch.name === "main" || branch.name === "master",
    // merge-base(x, x) is x: no spawn when the default branch is HEAD itself.
    base:
      branch.sha === headSha && !shallowCommits.has(headSha)
        ? headSha
        : mergeBase(hook.git, branch.sha, headSha, shallowCommits),
  };
}

const DEFAULT_REFS = [
  "refs/remotes/origin/HEAD",
  "refs/remotes/origin/main",
  "refs/remotes/origin/master",
  "refs/heads/main",
  "refs/heads/master",
] as const;

/**
 * The same choice as git/range.ts `findDefaultBranch(git, "remote-first")` (a test keeps them
 * equal), in one `for-each-ref` call: origin/HEAD's target, then origin/main, origin/master,
 * main, master; only refs that point at a commit count.
 */
export function defaultBranch(git: Git): { name: string; sha: string } | null {
  const listing = git.run([
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)",
    ...DEFAULT_REFS,
  ]);
  if (listing.status !== 0) {
    return null;
  }
  const refs = new Map<string, { sha: string; type: string; symref: string }>();
  for (const line of listing.stdout.toString("utf8").split("\n")) {
    const [name = "", sha = "", type = "", symref = ""] = line.split("\0");
    refs.set(name, { sha, type, symref });
  }
  const commit = (name: string) => {
    const ref = refs.get(name);
    return ref !== undefined && ref.type === "commit" ? ref.sha : null;
  };
  const head = refs.get("refs/remotes/origin/HEAD");
  if (head !== undefined && head.symref !== "") {
    const target = refs.get(head.symref) ?? null;
    const sha = target === null ? (head.type === "commit" ? head.sha : null) : commit(head.symref);
    if (sha !== null) {
      return {
        name: head.symref.replace(/^refs\/remotes\//, ""),
        sha,
      };
    }
  }
  for (const ref of DEFAULT_REFS.slice(1)) {
    const sha = commit(ref);
    if (sha !== null) {
      return { name: ref.replace(/^refs\/(remotes|heads)\//, ""), sha };
    }
  }
  return null;
}

function nulList(bytes: Buffer): string[] {
  return bytes
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0);
}

function gitFailed(what: string): (stderr: string) => WouldfailError {
  return (stderr) =>
    new WouldfailError(
      "WF-E401",
      `internal error: git ${what} failed (${stderr.trim().split("\n")[0] ?? "no output"})`,
    );
}

/**
 * Every changed path against `base`: tracked changes (renames as delete plus add, so both names
 * count) and untracked files not hidden by a `.gitignore` (M18; the hardened hook git rewrites
 * `--exclude-standard`). Sorted, de-duplicated. A nested repository is listed with a trailing `/`.
 */
export function changedPaths(git: Git, base: string): string[] {
  const tracked = git.ok(
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--name-only",
      "-z",
      "--ignore-submodules=dirty",
      "--end-of-options",
      base,
      "--",
    ],
    gitFailed("diff --name-only"),
  );
  const untracked = git.ok(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    gitFailed("ls-files"),
  );
  return [...new Set([...nulList(tracked), ...nulList(untracked)])].sort();
}

/**
 * Documentation that no scope rule, runner or tamper rule reads: a changed set of only these is
 * allowed without the engine (M12). `.txt` is not here: `requirements*.txt` is a runner input.
 */
const DOCS_ONLY = /\.(md|markdown|mdx|rst|adoc)$/i;

export function isDocsOnly(paths: readonly string[]): boolean {
  return paths.every((p) => DOCS_ONLY.test(p) && !p.endsWith("/"));
}

/** Files above this size are fingerprinted by size, mtime and inode instead of their bytes. */
export const MAX_HASHED_BYTES = 16 * 1024 * 1024;

/** How the fingerprint reads one working-tree path: never follows a final symlink. */
export interface FingerprintFs {
  lstat(path: string): {
    kind: "file" | "dir" | "symlink" | "other";
    size: number;
    mtimeMs: number;
    ino: number;
  } | null;
  read(path: string): Buffer | null;
  readlink(path: string): string | null;
  realpath(path: string): string | null;
}

export const nodeFingerprintFs: FingerprintFs = {
  lstat(path) {
    try {
      const s = lstatSync(path);
      const kind = s.isFile()
        ? "file"
        : s.isDirectory()
          ? "dir"
          : s.isSymbolicLink()
            ? "symlink"
            : "other";
      return { kind, size: s.size, mtimeMs: s.mtimeMs, ino: s.ino };
    } catch {
      return null;
    }
  },
  read(path) {
    try {
      return readFileSync(path);
    } catch {
      return null;
    }
  },
  readlink(path) {
    try {
      return readlinkSync(path);
    } catch {
      return null;
    }
  },
  realpath(path) {
    try {
      return realpathSync.native(path);
    } catch {
      return null;
    }
  },
};

/**
 * One path's content marker. Raw bytes are hashed in-process (no clean filter can apply); a
 * symlink by its target text; anything unreadable gets a marker, never an exception, so a
 * `chmod 000` cannot turn the fingerprint into a crash.
 */
export function pathMarker(root: string, path: string, fs: FingerprintFs): string {
  if (!isSafeRepoPath(path.endsWith("/") ? path.slice(0, -1) : path)) {
    return "unsafe";
  }
  if (path.endsWith("/")) {
    return "nested-repo";
  }
  const full = joinRepo(root, path);
  const stat = fs.lstat(full);
  if (stat === null) {
    return "absent";
  }
  if (stat.kind === "symlink") {
    return `link:${fs.readlink(full) ?? "?"}`;
  }
  if (stat.kind !== "file") {
    return stat.kind;
  }
  const real = fs.realpath(full);
  const realRoot = fs.realpath(root) ?? root;
  if (real === null || !real.startsWith(`${realRoot}/`)) {
    return "outside";
  }
  if (stat.size > MAX_HASHED_BYTES) {
    return `big:${stat.size}:${Math.trunc(stat.mtimeMs)}:${stat.ino}`;
  }
  const bytes = fs.read(full);
  return bytes === null ? "unreadable" : createHash("sha256").update(bytes).digest("hex");
}

/** The fingerprint format version; bump it when the inputs change. */
export const FINGERPRINT_FORMAT = 1;

/** sha256 over the base, the version and every changed path with its content marker (M12). */
export function hookFingerprint(input: {
  readonly root: string;
  readonly base: string;
  readonly version: string;
  readonly paths: readonly string[];
  readonly fs?: FingerprintFs;
}): string {
  const fs = input.fs ?? nodeFingerprintFs;
  const hash = createHash("sha256");
  hash.update(`wouldfail-fingerprint ${FINGERPRINT_FORMAT}\0${input.version}\0${input.base}\0`);
  for (const path of [...input.paths].sort()) {
    hash.update(`${path}\0${pathMarker(input.root, path, fs)}\0`);
  }
  return hash.digest("hex");
}

const CONFIG_NAMES = [JSON_CONFIG, PYPROJECT, ...EXECUTABLE_CONFIGS];

/** Reads the root config files of `commit` with one `ls-tree` and one `cat-file` call. */
function commitConfigReader(git: Git, commit: string, label: string): ConfigReader {
  const entries = lsTree(git, commit, CONFIG_NAMES);
  const blobs = new Map<string, Buffer>();
  const readable = [...entries.values()].filter((e) => e.type === "blob" && e.mode !== "120000");
  const bytes = readBlobs(
    git,
    readable.map((e) => e.sha),
  );
  for (const entry of readable) {
    const data = bytes.get(entry.sha);
    if (data !== undefined) {
      blobs.set(entry.path, data);
    }
  }
  return {
    label: `${label}:`,
    read: (name) => blobs.get(name) ?? null,
    exists: (name) => entries.has(name),
  };
}

/**
 * Hook policy (R-WD2, SEC-61): the base commit's config only, never the working tree's, never a
 * flag. Throws the config's own WouldfailError (WF-E203..E206, E209) when the base config is
 * invalid; the hook allows with a notice then (R5).
 */
export function hookPolicy(
  hook: HookGit,
  base: HookBase,
  fs: FsPort,
): ReturnType<typeof resolveConfig> {
  return resolveConfig({
    context: "hook",
    worktree: {
      label: "",
      read: (name) => fs.readFile(joinRepo(hook.repo.root, name)),
      exists: (name) => fs.lstat(joinRepo(hook.repo.root, name)) !== null,
    },
    base: commitConfigReader(hook.git, base.base, base.base.slice(0, 12)),
    explicit: null,
    flags: new Map(),
    noStrictBaseline: false,
  });
}

/** Where an unprivileged user can set, and clear, user file flags (`uchg`, `uappnd`). */
export const FLAG_PLATFORMS: readonly NodeJS.Platform[] = [
  "darwin",
  "freebsd",
  "openbsd",
  "netbsd",
];

/**
 * Clears the user file flags of `path` itself, never a link's target, as the sandbox wipe does
 * (`/usr/bin/chflags -h 0`, a fixed binary, a short timeout). For the hook's own state folder
 * (store.ts), which may not reach exec/ itself. True only when chflags ran and succeeded.
 */
export function clearPathFlags(
  path: string,
  platform: NodeJS.Platform = process.platform,
  proc: ProcPort = spawnSyncPort,
): boolean {
  if (!FLAG_PLATFORMS.includes(platform)) {
    return false;
  }
  return (
    proc.run("/usr/bin/chflags", ["-h", "0", path], { cwd: "/", env: {}, timeoutMs: 5000 })
      .status === 0
  );
}

/**
 * The command line of `pid` (`ps -p <pid> -o command=`), or null when it cannot be read. Used
 * only to decide whether a lock holder is really a wouldfail process (premortem M13).
 */
export function processCommand(
  pid: number,
  env: Readonly<Record<string, string | undefined>>,
  proc: ProcPort = spawnSyncPort,
): string | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const path = env["PATH"];
  const result = proc.run("ps", ["-p", String(pid), "-o", "command="], {
    cwd: "/",
    env: { LC_ALL: "C", ...(path === undefined ? {} : { PATH: path }) },
    timeoutMs: 5000,
  });
  const text = result.status === 0 ? result.stdout.toString("utf8").trim() : "";
  return text === "" ? null : text;
}

/**
 * OQ-16, P8-12, TC-RNG-034 (h): what the hook and `init --agent` say when no default branch
 * resolves, word for word the same in both.
 */
export const NO_DEFAULT_BRANCH =
  "no default branch was found (origin/HEAD, origin/main, origin/master, main or master)";
export const NO_DEFAULT_BRANCH_FIX =
  "restore the default ref with `git fetch origin` and `git remote set-head origin --auto`";

/**
 * WF-W207 (R-WD5, STATUS m12, TC-RNG-034): no remote-tracking default ref, so the base is a
 * local branch. The line says trust is reduced and that the agent can write that branch.
 */
export function localBaseAdvisory(branch: string): Advisory {
  const name = /^[A-Za-z0-9._/-]{1,100}$/.test(branch) ? branch : "default";
  return advisoryOf(
    "WF-W207",
    `reduced trust: the base \`${name}\` is a local branch the agent can write; no remote-tracking default ref (origin/HEAD, origin/main, origin/master) was found`,
  );
}

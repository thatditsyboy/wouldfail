/**
 * Range resolution (02 §2.2.1, FR-01, FR-02, D7, C-8, C-14, SEC-23, M-18).
 *
 * | input  | base                         | head       | kind       |
 * | none   | merge-base(default, HEAD)    | WORKTREE   | worktree   |
 * | A      | merge-base(A, HEAD)          | WORKTREE   | worktree   |
 * | A...B  | merge-base(A, B)             | B          | merge-base |
 * | A..B   | A                            | B          | two-dot    |
 */
import { WouldfailError } from "../core/errors.ts";
import type { FsPort } from "../core/ports.ts";
import { type RangeInfo, WORKTREE } from "../core/types.ts";
import type { Git } from "./exec.ts";

/** SEC-23 revision syntax. A leading `-` is refused on top, so a ref can never act as a flag. */
export const REF_PATTERN = /^[A-Za-z0-9._/~^@{}-]{1,256}$/;

export type RangeSpec =
  | { readonly kind: "default" }
  | { readonly kind: "single"; readonly ref: string }
  | { readonly kind: "three-dot" | "two-dot"; readonly left: string; readonly right: string };

function badRange(input: string, why: string): never {
  throw new WouldfailError("WF-E202", `invalid range ${JSON.stringify(input)}: ${why}`);
}

export function validateRef(ref: string, input: string): string {
  if (!REF_PATTERN.test(ref)) {
    badRange(input, `${JSON.stringify(ref)} is not a valid revision`);
  }
  if (ref.startsWith("-") || ref.startsWith(".") || ref.includes("..")) {
    badRange(input, `${JSON.stringify(ref)} is not a valid revision`);
  }
  return ref;
}

/** Parses the positional range argument. Throws WF-E202 on malformed syntax. */
export function parseRange(input: string | null): RangeSpec {
  if (input === null) {
    return { kind: "default" };
  }
  if (input.length === 0) {
    badRange(input, "it is empty");
  }
  const three = input.indexOf("...");
  if (three !== -1) {
    const left = input.slice(0, three);
    const right = input.slice(three + 3);
    if (left === "" || right === "") {
      badRange(input, "both sides of ... are required");
    }
    return { kind: "three-dot", left: validateRef(left, input), right: validateRef(right, input) };
  }
  const two = input.indexOf("..");
  if (two !== -1) {
    const left = input.slice(0, two);
    const right = input.slice(two + 2);
    if (left === "" || right === "") {
      badRange(input, "both sides of .. are required");
    }
    return { kind: "two-dot", left: validateRef(left, input), right: validateRef(right, input) };
  }
  return { kind: "single", ref: validateRef(input, input) };
}

export interface RepoInfo {
  /** Absolute path of the working tree root. */
  readonly root: string;
  /** Absolute git dir (a linked worktree's own dir when `.git` is a file). */
  readonly gitDir: string;
  readonly headSha: string;
  /** Boundary commits of a shallow clone (empty when the clone is complete). */
  readonly shallowCommits: ReadonlySet<string>;
}

/** WF-E301 outside a repo or with an unborn HEAD. Run with cwd = the user's directory. */
export function inspectRepo(git: Git, fs: FsPort): RepoInfo {
  const top = git.run([
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-path",
    "shallow",
  ]);
  if (top.status !== 0) {
    throw new WouldfailError("WF-E301", "not a git repository (or any parent directory)");
  }
  const [root = "", gitDir = "", shallowPath = ""] = top.stdout.toString("utf8").split("\n");
  const head = git.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status !== 0) {
    throw new WouldfailError("WF-E301", "the repository has no commits yet");
  }
  // `--git-path` may be relative to the cwd git ran in.
  const shallowFile = shallowPath.startsWith("/") ? shallowPath : `${git.cwd}/${shallowPath}`;
  const listed = fs.readFile(shallowFile)?.toString("utf8") ?? "";
  return {
    root,
    gitDir,
    headSha: head.stdout.toString("utf8").trim(),
    shallowCommits: new Set(listed.split("\n").filter((line) => /^[0-9a-f]{40,64}$/.test(line))),
  };
}

/** `rev-parse --verify --quiet --end-of-options <ref>^{commit}`; WF-E302 when absent. */
export function resolveCommit(git: Git, ref: string): string {
  const result = git.run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  const sha = result.stdout.toString("utf8").trim();
  if (result.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    throw new WouldfailError("WF-E302", `ref not found: ${ref}`);
  }
  return sha;
}

/** The tree of a resolved commit (`<sha>^{tree}`), for the default seed (02 §2.4.3 step 5). */
export function resolveTree(git: Git, commit: string): string {
  const result = git.run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${commit}^{tree}`,
  ]);
  const sha = result.stdout.toString("utf8").trim();
  if (result.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    throw new WouldfailError("WF-E302", `ref not found: ${commit}`);
  }
  return sha;
}

function tryResolve(git: Git, ref: string): string | null {
  const result = git.run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  return result.status === 0 ? result.stdout.toString("utf8").trim() : null;
}

/** Default branch (C-8): origin/HEAD, then main, master, origin/main, origin/master. */
export function findDefaultBranch(
  git: Git,
  order: "cli" | "remote-first" = "cli",
): { name: string; sha: string } | null {
  const symbolic = git.run(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const ref = symbolic.stdout.toString("utf8").trim();
    const sha = tryResolve(git, ref);
    if (sha !== null) {
      return { name: ref.replace(/^refs\/remotes\//, ""), sha };
    }
  }
  const local: ReadonlyArray<readonly [string, string]> = [
    ["refs/heads/main", "main"],
    ["refs/heads/master", "master"],
  ];
  const remote: ReadonlyArray<readonly [string, string]> = [
    ["refs/remotes/origin/main", "origin/main"],
    ["refs/remotes/origin/master", "origin/master"],
  ];
  // R-WD2: in hook mode the remote-tracking refs win over local branches the agent commits to.
  const candidates = order === "cli" ? [...local, ...remote] : [...remote, ...local];
  for (const [ref, name] of candidates) {
    const sha = tryResolve(git, ref);
    if (sha !== null) {
      return { name, sha };
    }
  }
  return null;
}

/** merge-base(a, b); WF-E311 when there is none, or when a shallow cut may hide the real one. */
export function mergeBase(
  git: Git,
  a: string,
  b: string,
  shallowCommits: ReadonlySet<string>,
): string {
  const shallow = shallowCommits.size > 0;
  const result = git.run(["merge-base", a, b]);
  const sha = result.stdout.toString("utf8").trim();
  if (result.status !== 0 || sha.length === 0) {
    throw new WouldfailError(
      "WF-E311",
      shallow
        ? "no merge base: the clone is shallow"
        : "no merge base: the histories are unrelated",
    );
  }
  if (shallowCommits.has(sha)) {
    throw new WouldfailError(
      "WF-E311",
      "no reliable merge base: the clone is shallow and history stops at the merge base",
    );
  }
  return sha;
}

export function resolveRange(
  git: Git,
  repo: RepoInfo,
  input: string | null,
  order: "cli" | "remote-first" = "cli",
): RangeInfo {
  const spec = parseRange(input);
  switch (spec.kind) {
    case "default": {
      const branch = findDefaultBranch(git, order);
      if (branch === null) {
        throw new WouldfailError(
          "WF-E208",
          "no default branch: none of origin/HEAD, main, master, origin/main, origin/master exists",
        );
      }
      const base = mergeBase(git, branch.sha, repo.headSha, repo.shallowCommits);
      return { input, kind: "worktree", base, head: WORKTREE, defaultBranch: branch.name };
    }
    case "single": {
      const ref = resolveCommit(git, spec.ref);
      const base = mergeBase(git, ref, repo.headSha, repo.shallowCommits);
      return { input, kind: "worktree", base, head: WORKTREE, defaultBranch: null };
    }
    case "three-dot": {
      const left = resolveCommit(git, spec.left);
      const right = resolveCommit(git, spec.right);
      const base = mergeBase(git, left, right, repo.shallowCommits);
      return { input, kind: "merge-base", base, head: right, defaultBranch: null };
    }
    case "two-dot": {
      const left = resolveCommit(git, spec.left);
      const right = resolveCommit(git, spec.right);
      return { input, kind: "two-dot", base: left, head: right, defaultBranch: null };
    }
  }
}

/**
 * Action pull_request range (02 §2.2.1, M-18): when HEAD is the PR merge commit with parents
 * [base, head], the range is `base..HEAD`; otherwise `base...head`.
 */
export function resolvePrRange(
  git: Git,
  repo: RepoInfo,
  baseSha: string,
  headSha: string,
): RangeInfo {
  for (const sha of [baseSha, headSha]) {
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      badRange(`${baseSha}...${headSha}`, "pull request SHAs must be 40 hex characters");
    }
  }
  const parents = git.run(["rev-list", "--parents", "-n", "1", repo.headSha]);
  const ids = parents.stdout.toString("utf8").trim().split(" ");
  if (parents.status === 0 && ids.length === 3 && ids[1] === baseSha && ids[2] === headSha) {
    return {
      input: `${baseSha}..HEAD`,
      kind: "two-dot",
      base: baseSha,
      head: repo.headSha,
      defaultBranch: null,
    };
  }
  const base = resolveCommit(git, baseSha);
  const head = resolveCommit(git, headSha);
  return {
    input: `${baseSha}...${headSha}`,
    kind: "merge-base",
    base: mergeBase(git, base, head, repo.shallowCommits),
    head,
    defaultBranch: null,
  };
}

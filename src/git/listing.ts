/**
 * Whole-tree file listings for the tamper engine: every path at a commit, every path in the
 * working tree, and the untracked files that ignore rules hide (premortem M18). Paths that are
 * not safe repo paths are dropped.
 */
import { isSafeRepoPath } from "../core/paths.ts";
import { type RangeInfo, WORKTREE } from "../core/types.ts";
import type { Git } from "./exec.ts";
import { throwIfPartialCloneGap } from "./objects.ts";

function nulSplit(stdout: Buffer): string[] {
  return stdout
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0 && isSafeRepoPath(p));
}

/** Every file in `commit`'s tree; empty when git refuses. */
export function listTree(git: Git, commit: string): string[] {
  const args = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", "--end-of-options", commit];
  const listing = git.run(args);
  if (listing.status !== 0) {
    // A treeless clone missing this tree is WF-E329, never a silently empty listing.
    throwIfPartialCloneGap(git, args);
    return [];
  }
  return nulSplit(listing.stdout);
}

/** Every file at head: the head tree, or tracked plus untracked-not-ignored for the worktree. */
export function listHead(git: Git, range: RangeInfo): string[] {
  if (range.head !== WORKTREE) {
    return listTree(git, range.head);
  }
  const listing = git.run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  return listing.status === 0 ? nulSplit(listing.stdout) : [];
}

export const MAX_IGNORED = 5000;

const DEPENDENCY_DIR =
  /^(node_modules|\.venv|venv|\.git|site-packages|__pycache__|dist|build|coverage)$/;

/**
 * Ignored untracked files, at most MAX_IGNORED. Ignored directories are expanded unless a path
 * segment names a dependency or build directory, which is ignored for ordinary reasons.
 */
export function listIgnored(git: Git): string[] {
  const top = git.run([
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  if (top.status !== 0) {
    return [];
  }
  const out: string[] = [];
  for (const entry of top.stdout.toString("utf8").split("\0")) {
    if (entry === "" || out.length >= MAX_IGNORED) {
      continue;
    }
    if (!entry.endsWith("/")) {
      out.push(entry);
      continue;
    }
    if (entry.split("/").some((s) => DEPENDENCY_DIR.test(s))) {
      continue;
    }
    const inner = git.run([
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
      "--",
      entry,
    ]);
    if (inner.status === 0) {
      out.push(...nulSplit(inner.stdout).slice(0, MAX_IGNORED - out.length));
    }
  }
  return out.filter(isSafeRepoPath);
}

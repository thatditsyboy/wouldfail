/**
 * Head materialization (02 §2.2.1, FR-01, TC-RNG-021/022). When the range head is a commit, a
 * sandbox seeded from the working tree must hold that commit's tracked content instead:
 * every tracked path whose working-tree content differs from `head` is rewritten from `head`,
 * or deleted when `head` does not have it. Untracked files are left as they are. Every write and
 * delete goes through core/safe-fs, so a symlinked directory in the copy is never traversed.
 */
import { WouldfailError } from "../core/errors.ts";
import { isSafeRepoPath } from "../core/paths.ts";
import type { FsPort } from "../core/ports.ts";
import { safeRemove, safeWrite } from "../core/safe-fs.ts";
import { lsTree, readBlobs } from "./blobs.ts";
import { DIFF_SAFETY, type Git } from "./exec.ts";

export interface MaterializeResult {
  readonly written: readonly string[];
  readonly deleted: readonly string[];
  /** Paths left alone: unsafe (SEC-20), or symlinks and submodules at head. */
  readonly skipped: readonly string[];
}

/** Tracked paths whose working-tree content differs from `head`. */
export function pathsDifferingFrom(git: Git, head: string): string[] {
  const stdout = git.ok(
    ["diff", ...DIFF_SAFETY, "--no-renames", "--name-only", "-z", "--end-of-options", head, "--"],
    (stderr) =>
      new WouldfailError(
        "WF-E401",
        `internal error: git diff --name-only failed (${stderr.trim()})`,
      ),
  );
  return stdout
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0);
}

/** Rewrites `dir` (a copy of the working tree) so tracked content equals commit `head`. */
export function materializeHead(
  git: Git,
  head: string,
  dir: string,
  fs: FsPort,
): MaterializeResult {
  const paths = pathsDifferingFrom(git, head);
  const safe = paths.filter(isSafeRepoPath);
  const entries = lsTree(git, head, safe);
  const blobs = readBlobs(
    git,
    [...entries.values()].filter((e) => e.type === "blob" && e.mode !== "120000").map((e) => e.sha),
  );
  const written: string[] = [];
  const deleted: string[] = [];
  const skipped: string[] = paths.filter((p) => !isSafeRepoPath(p));
  for (const path of safe) {
    const entry = entries.get(path);
    if (entry === undefined) {
      (safeRemove(fs, dir, path) ? deleted : skipped).push(path);
      continue;
    }
    const bytes = blobs.get(entry.sha);
    // Symlinks and submodules at head are not materialized (they are never mutated, SEC-20).
    if (bytes === undefined || !safeWrite(fs, dir, path, bytes)) {
      skipped.push(path);
      continue;
    }
    written.push(path);
  }
  return { written, deleted, skipped };
}

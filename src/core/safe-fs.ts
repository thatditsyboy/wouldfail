/**
 * SEC-20 writes and deletes inside a sandbox root (review M3). Every parent component between
 * the root and the target is checked with `lstat` and must be a real directory, never a symlink;
 * missing directories are created one level at a time after their parent is checked. Writes go
 * to a temp file in the same directory and are renamed over the target, so a symlink at the
 * target is replaced, never followed. Nothing outside the root is ever written or deleted.
 */
import { isSafeRepoPath, joinRepo } from "./paths.ts";
import type { FsPort } from "./ports.ts";

let counter = 0;

/** Creates or checks every parent of `rel` under `root`; false when one is not a real directory. */
function safeParents(fs: FsPort, root: string, rel: string, create: boolean): boolean {
  const parts = rel.split("/").slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = joinRepo(current, part);
    const stat = fs.lstat(current);
    if (stat === null) {
      if (!create) {
        return false;
      }
      fs.mkdirp(current);
      if (fs.lstat(current)?.kind !== "dir") {
        return false;
      }
    } else if (stat.kind !== "dir") {
      return false;
    }
  }
  return true;
}

/** Writes `bytes` to `root/rel`. Returns false (and writes nothing) when the path is unsafe. */
export function safeWrite(fs: FsPort, root: string, rel: string, bytes: Buffer): boolean {
  if (!isSafeRepoPath(rel) || fs.lstat(root)?.kind !== "dir" || !safeParents(fs, root, rel, true)) {
    return false;
  }
  const target = joinRepo(root, rel);
  if (fs.lstat(target)?.kind === "dir") {
    return false;
  }
  const temp = `${target.slice(0, target.lastIndexOf("/") + 1)}.wf-tmp-${process.pid}-${counter++}`;
  fs.writeFile(temp, bytes);
  fs.rename(temp, target);
  return true;
}

/** Deletes `root/rel` (a file or a symlink itself). Returns false when the path is unsafe. */
export function safeRemove(fs: FsPort, root: string, rel: string): boolean {
  if (
    !isSafeRepoPath(rel) ||
    fs.lstat(root)?.kind !== "dir" ||
    !safeParents(fs, root, rel, false)
  ) {
    return false;
  }
  const target = joinRepo(root, rel);
  const stat = fs.lstat(target);
  if (stat === null) {
    return true;
  }
  if (stat.kind === "dir") {
    return false;
  }
  fs.remove(target);
  return true;
}

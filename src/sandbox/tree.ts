/**
 * `lstat`-based recursive delete (SEC-26, AB-39): a symlink is unlinked, never followed, so a test
 * that swaps a sandbox directory for a link to `$HOME` loses only the link.
 */
import type { TreeFs } from "../core/ports.ts";

export interface DeleteReport {
  readonly removed: number;
  /** Paths left in place because they could not be removed. */
  readonly refused: readonly string[];
}

/**
 * One removal, retried once after clearing the flags of the path and its parent and opening the
 * parent (a test may set `uchg` on a file or make its folder read-only). False when it stays.
 */
export function removeOne(fs: TreeFs, path: string, remove: (path: string) => void): boolean {
  try {
    remove(path);
    return true;
  } catch {
    // Retried below.
  }
  const parent = path.slice(0, Math.max(0, path.lastIndexOf("/"))) || "/";
  for (const p of [path, parent]) {
    try {
      fs.clearFlags?.(p);
    } catch {
      // Best effort: the retry says whether it worked.
    }
  }
  try {
    fs.chmod(parent, 0o700);
  } catch {
    // Best effort, as above.
  }
  try {
    remove(path);
    return true;
  } catch {
    return fs.lstat(path) === null;
  }
}

export function deleteTree(fs: TreeFs, path: string): DeleteReport {
  const refused: string[] = [];
  let removed = 0;
  const walk = (current: string): void => {
    const stat = fs.lstat(current);
    if (stat === null) {
      return;
    }
    if (stat.kind === "dir") {
      // A test may have removed the permissions or set flags: the walk must still empty it.
      try {
        fs.chmod(current, 0o700);
      } catch {
        // Best effort: rmdir below reports what is left.
      }
      for (const name of fs.readdir(current)) {
        walk(`${current}/${name}`);
      }
      if (removeOne(fs, current, (p) => fs.rmdir(p))) {
        removed++;
      } else {
        refused.push(current);
      }
      return;
    }
    if (removeOne(fs, current, (p) => fs.remove(p))) {
      removed++;
    } else {
      refused.push(current);
    }
  };
  walk(path);
  return { removed, refused };
}

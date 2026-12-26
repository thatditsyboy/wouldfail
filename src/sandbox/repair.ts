/**
 * Keeping a worker's sandbox pristine between runs (premortem M1, N-PM-14). After every mutant
 * (and after the baseline in `s0`) the sandbox is walked without following symlinks and compared
 * with its seed manifest: entries a test created are removed, entries it changed, replaced or
 * removed are restored from their pristine source, so no state leaks from one mutant to the next.
 * The walk reports whether anything had to be repaired: a kill observed in a sandbox that started
 * dirty is never trusted (the caller re-runs it).
 */
import { joinRepo } from "../core/paths.ts";
import type { TreeFs } from "../core/ports.ts";
import { copyEntry, type Manifest, remember } from "./seed.ts";
import { deleteTree, removeOne } from "./tree.ts";

export interface RepairInput {
  readonly fs: TreeFs;
  /** Realpath of the user's repo root (pristine source of copied files). */
  readonly repo: string;
  /** The sandbox working directory. */
  readonly dir: string;
  readonly manifest: Manifest;
  /** Pristine bytes for paths that differ from the repo copy (materialised head content). */
  readonly pristine: ReadonlyMap<string, Buffer>;
  /** Top-level entries left alone (the opt-in sandbox `.git`, SEC-22). */
  readonly unmanaged?: ReadonlySet<string>;
}

export interface RepairReport {
  readonly removed: readonly string[];
  readonly restored: readonly string[];
  /**
   * Absolute paths the repair could not remove or restore, even after clearing flags and modes
   * (a Linux `chattr +i`, a root-owned file). The caller must not run on a sandbox with any.
   */
  readonly refused: readonly string[];
}

function same(
  entry: { kind: string; size: number; mtimeMs: number; ino: number; target?: string },
  now: { kind: string; size: number; mtimeMs: number; ino: number; target?: string },
): boolean {
  if (entry.kind !== now.kind) {
    return false;
  }
  if (entry.kind === "dir") {
    return entry.ino === now.ino;
  }
  if (entry.kind === "symlink") {
    return entry.target === now.target && entry.ino === now.ino;
  }
  return entry.size === now.size && entry.mtimeMs === now.mtimeMs && entry.ino === now.ino;
}

/** A path the repair could not remove; the walk records it in `refused`. */
class RepairRefused extends Error {
  readonly paths: readonly string[];
  constructor(paths: readonly string[]) {
    super(`could not remove ${paths.join(", ")}`);
    this.paths = paths;
  }
}

/** `restore`, with every failure recorded instead of thrown: the caller decides. */
function tryRestore(input: RepairInput, rel: string, refused: string[]): void {
  try {
    restore(input, rel);
  } catch (error: unknown) {
    refused.push(...(error instanceof RepairRefused ? error.paths : [joinRepo(input.dir, rel)]));
  }
}

function restore(input: RepairInput, rel: string): void {
  const { fs, dir, manifest } = input;
  const entry = manifest.get(rel);
  const full = joinRepo(dir, rel);
  const stat = fs.lstat(full);
  if (stat !== null) {
    if (stat.kind === "dir" && entry?.kind !== "dir") {
      const left = deleteTree(fs, full).refused;
      if (left.length > 0) {
        throw new RepairRefused(left);
      }
    } else if (stat.kind !== "dir" && !removeOne(fs, full, (p) => fs.remove(p))) {
      throw new RepairRefused([full]);
    }
  }
  if (entry === undefined) {
    return;
  }
  if (entry.kind === "dir") {
    if (fs.lstat(full) === null) {
      fs.mkdirp(full);
    }
    remember(fs, dir, rel, manifest);
    return;
  }
  if (entry.kind === "symlink" && entry.target !== undefined) {
    fs.symlink(entry.target, full);
    remember(fs, dir, rel, manifest);
    return;
  }
  const bytes = input.pristine.get(rel);
  if (bytes !== undefined) {
    fs.writeFile(full, bytes);
    remember(fs, dir, rel, manifest);
    return;
  }
  manifest.delete(rel);
  copyEntry(input, rel, manifest, []);
}

/**
 * Walks the sandbox and repairs it. Directories that are symlinks (the `node_modules` mirror
 * entries) are compared as links and never entered.
 */
export function repairSandbox(input: RepairInput): RepairReport {
  const { fs, dir, manifest } = input;
  const removed: string[] = [];
  const restored: string[] = [];
  const refused: string[] = [];
  const seen = new Set<string>();
  if (fs.lstat(dir) === null) {
    // The whole working directory was removed (TC-EXE-045): rebuild it from the manifest.
    fs.mkdirp(dir);
  }
  const walk = (rel: string) => {
    const full = rel === "" ? dir : joinRepo(dir, rel);
    for (const name of fs.readdir(full).sort()) {
      const childRel = rel === "" ? name : `${rel}/${name}`;
      if (rel === "" && input.unmanaged?.has(name) === true) {
        continue;
      }
      const childFull = joinRepo(dir, childRel);
      const stat = fs.lstatFull(childFull);
      if (stat === null) {
        continue;
      }
      const entry = manifest.get(childRel);
      if (entry === undefined) {
        if (stat.kind === "dir") {
          refused.push(...deleteTree(fs, childFull).refused);
        } else if (!removeOne(fs, childFull, (p) => fs.remove(p))) {
          refused.push(childFull);
        }
        removed.push(childRel);
        continue;
      }
      seen.add(childRel);
      const now = {
        kind: stat.kind,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        ...(stat.kind === "symlink" ? { target: fs.readlink(childFull) ?? "" } : {}),
      };
      if (!same(entry, now)) {
        tryRestore(input, childRel, refused);
        restored.push(childRel);
        if (manifest.get(childRel)?.kind === "dir") {
          walk(childRel);
        }
        continue;
      }
      if (stat.kind === "dir") {
        walk(childRel);
      }
    }
  };
  walk("");
  // Entries a test deleted (and that no restore above recreated), parents first.
  for (const rel of [...manifest.keys()].sort()) {
    if (!seen.has(rel) && !restored.includes(rel) && fs.lstat(joinRepo(dir, rel)) === null) {
      tryRestore(input, rel, refused);
      restored.push(rel);
    }
  }
  return { removed, restored, refused };
}

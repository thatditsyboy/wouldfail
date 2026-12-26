/**
 * Run roots and their removal (02 §2.5, SEC-26, premortem M2, R-PM6).
 *
 * Every root is a `mkdtemp(<tmp>/tmp-)` directory (mode 0700, neutral name) with an
 * `.owner.json` the stale sweep looks for. Deletion is an `lstat` walk that unlinks a symlink
 * and never follows it, and that refuses a root whose realpath is not directly under the system
 * temp dir. On a signal a root is renamed to a fresh trash name in one `rename` and the reaper
 * deletes it.
 */
import type { TreeFs } from "../core/ports.ts";
import { type DeleteReport, deleteTree } from "./tree.ts";

export type { DeleteReport } from "./tree.ts";

export const OWNER_FILE = ".owner.json";
export const OWNER_MAGIC = "wf1";
const ROOT_NAME = /^tmp-[A-Za-z0-9]+$/;

export interface OwnerRecord {
  readonly magic: typeof OWNER_MAGIC;
  readonly pid: number;
  readonly uid: number;
  readonly startedAt: string;
  readonly version: string;
  readonly runId: string;
  /** The reaper's pid and start key, once it runs; the sweep spares roots it still holds. */
  readonly reaper: { readonly pid: number; readonly start: string } | null;
}

/** Creates a run root under `tmp` (the realpath of the system temp dir) and writes its owner file. */
export function createRoot(fs: TreeFs, tmp: string, owner: OwnerRecord): string {
  const root = fs.mkdtemp(`${tmp}/tmp-`);
  fs.chmod(root, 0o700);
  writeOwner(fs, root, owner);
  return root;
}

export function writeOwner(fs: TreeFs, root: string, owner: OwnerRecord): void {
  fs.writeFile(`${root}/${OWNER_FILE}.tmp`, JSON.stringify(owner));
  fs.chmod(`${root}/${OWNER_FILE}.tmp`, 0o600);
  fs.rename(`${root}/${OWNER_FILE}.tmp`, `${root}/${OWNER_FILE}`);
}

/** True when `root` is a run-root name directly under `tmp`. */
export function isRootPath(root: string, tmp: string): boolean {
  const slash = root.lastIndexOf("/");
  return root.slice(0, slash) === tmp && ROOT_NAME.test(root.slice(slash + 1));
}

/**
 * Deletes `root` and everything under it without following a symlink anywhere (TC-CLN-008,
 * TC-CLN-009, TC-SEC-039). The root itself must resolve to itself directly under `tmp`.
 */
export function deleteRoot(fs: TreeFs, root: string, tmp: string): DeleteReport {
  if (!isRootPath(root, tmp) || fs.realpath(root) !== root) {
    return { removed: 0, refused: [root] };
  }
  return deleteTree(fs, root);
}

/** Renames `root` to a fresh trash name beside it (R-PM6) and returns that name. */
export function trashRoot(fs: TreeFs, root: string, token: string): string | null {
  const slash = root.lastIndexOf("/");
  const trash = `${root.slice(0, slash)}/tmp-${token}`;
  try {
    fs.rename(root, trash);
    return trash;
  } catch {
    return null;
  }
}

export interface SweepDeps {
  readonly fs: TreeFs;
  readonly tmp: string;
  readonly uid: number;
  /** True when a process with this pid exists (any owner). */
  readonly pidAlive: (pid: number) => boolean;
  /** True when this pid is alive and is still the process with this start key. */
  readonly sameProcess: (pid: number, start: string) => boolean;
}

/** Parses an owner file; anything malformed is not ours. */
export function parseOwner(bytes: Buffer | null): OwnerRecord | null {
  if (bytes === null || bytes.length > 4096) {
    return null;
  }
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Partial<OwnerRecord> | null;
    if (
      value === null ||
      typeof value !== "object" ||
      value.magic !== OWNER_MAGIC ||
      !Number.isInteger(value.pid) ||
      !Number.isInteger(value.uid)
    ) {
      return null;
    }
    return value as OwnerRecord;
  } catch {
    return null;
  }
}

/**
 * The stale sweep (SEC-26, §3.6.3, TC-CLN-006, TC-CLN-024): deletes `tmp-*` roots whose owner
 * file is valid, belongs to this uid, names a dead owner pid, and whose reaper (if recorded) is
 * no longer alive. No age condition. Anything without a valid owner file is never touched.
 */
export function sweepStale(deps: SweepDeps): string[] {
  const swept: string[] = [];
  for (const name of deps.fs.readdir(deps.tmp).sort()) {
    const root = `${deps.tmp}/${name}`;
    if (!ROOT_NAME.test(name) || deps.fs.lstat(root)?.kind !== "dir") {
      continue;
    }
    const owner = parseOwner(deps.fs.readFile(`${root}/${OWNER_FILE}`));
    if (owner === null || owner.uid !== deps.uid || deps.pidAlive(owner.pid)) {
      continue;
    }
    if (owner.reaper !== null && deps.sameProcess(owner.reaper.pid, owner.reaper.start)) {
      continue;
    }
    deleteRoot(deps.fs, root, deps.tmp);
    swept.push(name);
  }
  return swept;
}

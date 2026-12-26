/**
 * `<git-dir>/wouldfail/` (R13, 03 §1.1 step 8, SEC-44/45/56): the hook's only writable place.
 *
 * - the directory is 0700 and every file 0600; the directory must be a real directory (never a
 *   symlink), so nothing is ever written outside it (TC-HK-026, TC-SEC-063);
 * - writes go to a temp file in the same directory and are renamed over the target;
 * - reads are capped; anything unreadable, oversized or malformed reads as "no state", and a
 *   forged or missing state is never better than no state (R-PM5): the caller re-runs the
 *   engine rather than trust it.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { clearPathFlags, FLAG_PLATFORMS } from "../core/hook-scope.ts";

export const STATE_FILE = "hook-state.json";
export const REPORT_FILE = "last-report.json";
export const LOCK_FILE = "hook.lock";
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_REPORT_BYTES = 64 * 1024 * 1024;

/**
 * macOS and BSD: clears the user file flags (`uchg`, `uappnd`, ...) an agent can set without any
 * privilege on our own folder or one of our files, the same way the sandbox wipe does
 * (`/usr/bin/chflags -h 0`, never through a link). Only a real file or directory (lstat) owned by
 * this user, and only after a write was refused, so a normal Stop starts no process. System flags
 * (`schg`) need root and stay set: false, and the caller says NOT MEASURED.
 */
export function clearOwnFlags(
  path: string,
  uid: number | undefined = process.getuid?.(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!FLAG_PLATFORMS.includes(platform)) {
    return false;
  }
  try {
    const stat = lstatSync(path);
    if (!(stat.isDirectory() || stat.isFile()) || (uid !== undefined && stat.uid !== uid)) {
      return false;
    }
    return clearPathFlags(path, platform);
  } catch {
    return false;
  }
}

/** Runs `write` once more after clearing our own flags on `path`, when the first try hit EPERM. */
export function retryUnflagged<T>(path: string, write: () => T): T {
  try {
    return write();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM" || !clearOwnFlags(path)) {
      throw error;
    }
    return write();
  }
}

/**
 * `<git-dir>/wouldfail`, created 0700 when missing; null when it is not a real directory. A real
 * directory (lstat: never through a symlink) owned by this user is put back to exactly 0700: open
 * to others it is tightened, and one whose owner bits were taken away (say 0500, which any
 * unprivileged agent can set) is repaired, so a lock-out never stops the round counter. The state
 * read from it is still untrusted (R-PM5). `uid` is for tests; it defaults to this process's.
 */
export function stateDir(
  gitDir: string,
  uid: number | undefined = process.getuid?.(),
): string | null {
  const dir = `${gitDir}/wouldfail`;
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined) {
      mkdirSync(dir, { mode: 0o700 });
    } else if (!stat.isDirectory()) {
      return null;
    }
    // The mode is checked and set through one handle opened without following a link, so a
    // swap for a symlink after the lstat above cannot redirect the chmod.
    const fd = openOwnDir(dir, uid);
    try {
      const again = fstatSync(fd);
      if (!again.isDirectory()) {
        return null;
      }
      const own = uid === undefined || again.uid === uid;
      if ((again.mode & 0o077) !== 0 || (own && (again.mode & 0o700) !== 0o700)) {
        retryUnflagged(dir, () => fchmodSync(fd, 0o700));
      }
    } finally {
      closeSync(fd);
    }
    return dir;
  } catch {
    return null;
  }
}

const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

/**
 * Opens our state folder without following a link. The open needs the read bit, so a folder of
 * ours with it taken away (0300, 0100, 0000, with or without uchg) is first put back to 0700 by
 * path, after lstat shows a real directory owned by this user, and opened again (PS-31).
 */
function openOwnDir(dir: string, uid: number | undefined): number {
  try {
    return openSync(dir, DIR_FLAGS);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    const stat = lstatSync(dir);
    const own = uid === undefined || stat.uid === uid;
    if ((code !== "EACCES" && code !== "EPERM") || !stat.isDirectory() || !own) {
      throw error;
    }
    retryUnflagged(dir, () => chmodSync(dir, 0o700));
    return openSync(dir, DIR_FLAGS);
  }
}

/** A regular file's bytes (never through a symlink), or null. */
export function readCapped(path: string, max: number): Buffer | null {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile() || stat.size > max) {
      return null;
    }
    const bytes = readFileSync(path);
    return bytes.length > max ? null : bytes;
  } catch {
    return null;
  }
}

/** Atomic 0600 write of `name` inside `dir`; false when it could not be written. */
export function writeAtomic(dir: string, name: string, data: string | Buffer): boolean {
  const temp = `${dir}/.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    // A flag on the folder refuses the temp file; one on the target refuses the rename.
    const fd = retryUnflagged(dir, () => openSync(temp, "wx", 0o600));
    try {
      writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    } finally {
      closeSync(fd);
    }
    retryUnflagged(`${dir}/${name}`, () => renameSync(temp, `${dir}/${name}`));
    return true;
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      // Already gone.
    }
    return false;
  }
}

export function readStateBytes(dir: string): Buffer | null {
  return readCapped(`${dir}/${STATE_FILE}`, MAX_STATE_BYTES);
}

export function readReportBytes(dir: string): Buffer | null {
  return readCapped(`${dir}/${REPORT_FILE}`, MAX_REPORT_BYTES);
}

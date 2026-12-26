import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Clock, FileStat, FsPort, TreeFs } from "./ports.ts";

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function kindOf(stat: import("node:fs").Stats): FileStat["kind"] {
  if (stat.isSymbolicLink()) {
    return "symlink";
  }
  if (stat.isFile()) {
    return "file";
  }
  return stat.isDirectory() ? "dir" : "other";
}

/** The real filesystem. */
export const nodeFs: FsPort = {
  readFile(path) {
    try {
      const stat = lstatSync(path);
      return stat.isFile() ? readFileSync(path) : null;
    } catch (error: unknown) {
      if (isMissing(error)) {
        return null;
      }
      throw error;
    }
  },
  lstat(path) {
    try {
      const stat = lstatSync(path);
      return { kind: kindOf(stat), size: stat.size, mode: stat.mode & 0o7777 };
    } catch (error: unknown) {
      if (isMissing(error)) {
        return null;
      }
      throw error;
    }
  },
  realpath(path) {
    try {
      // PS-25: the file system's own spelling (case and Unicode form), so a containment check
      // can compare strings on case- and normalization-insensitive disks too.
      return realpathSync.native(path);
    } catch (error: unknown) {
      if (isMissing(error)) {
        return null;
      }
      throw error;
    }
  },
  writeFile(path, data) {
    writeFileSync(path, data);
  },
  remove(path) {
    rmSync(path, { force: true });
  },
  mkdirp(path) {
    mkdirSync(path, { recursive: true });
  },
  rename(from, to) {
    renameSync(from, to);
  },
};

function orNull<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error: unknown) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }
}

/** The real filesystem, with the sandbox operations (02 §2.5). */
export const nodeTreeFs: TreeFs = {
  ...nodeFs,
  lstatFull(path) {
    return orNull(() => {
      const stat = lstatSync(path);
      return {
        kind: kindOf(stat),
        size: stat.size,
        mode: stat.mode & 0o7777,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        nlink: stat.nlink,
      };
    });
  },
  cloneFile(from, to) {
    // COPYFILE_FICLONE: reflink where supported (APFS, btrfs, xfs), else a byte copy. Never a link.
    copyFileSync(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  },
  symlink(target, path) {
    symlinkSync(target, path);
  },
  readlink(path) {
    return orNull(() => readlinkSync(path));
  },
  readdir(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  utimes(path, seconds) {
    lutimesSync(path, seconds, seconds);
  },
  rmdir(path) {
    rmdirSync(path);
  },
  chmod(path, mode) {
    chmodSync(path, mode);
  },
  mkdtemp(prefix) {
    return mkdtempSync(prefix);
  },
  freeBytes(path) {
    try {
      const stat = statfsSync(path);
      return Number(stat.bavail) * Number(stat.bsize);
    } catch {
      return null;
    }
  },
};

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
};

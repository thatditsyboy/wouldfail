/**
 * Changed files and changed lines for a resolved range (02 §2.2.2, FR-02, FR-03, SEC-20, SEC-73).
 *
 * Three git calls with identical options (`--raw -z`, `--numstat -z`, `-U0` patch) list the
 * same paths in the same order; they are zipped and cross-checked, and any disagreement is
 * WF-E401 rather than a silent mis-scope (TC-DIF-021). For a working-tree range, untracked
 * non-ignored files are added and every line of them counts as changed.
 *
 * `--ignore-cr-at-eol` drops EOL-only edits, and the patch parser drops a BOM-only line 1
 * (N-W40-1), so neither produces phantom changed lines.
 */
import { appendAll } from "../core/arrays.ts";
import { WouldfailError } from "../core/errors.ts";
import type { Logger } from "../core/log.ts";
import { comparePaths, isSafeRepoPath, joinRepo } from "../core/paths.ts";
import type { FileStat, FsPort } from "../core/ports.ts";
import { type DiffFile, type DiffStatus, type RangeInfo, WORKTREE } from "../core/types.ts";
import { lsTree, readBlobs } from "./blobs.ts";
import { DIFF_SAFETY, type Git } from "./exec.ts";
import {
  type NumstatEntry,
  type PatchSection,
  parseNumstatZ,
  parsePatch,
  parseRawZ,
  type RawEntry,
} from "./parse.ts";

const DIFF_OPTIONS: readonly string[] = Object.freeze([
  ...DIFF_SAFETY,
  "-M50%",
  "--diff-filter=AMRDT",
  "--ignore-cr-at-eol",
  "--ignore-submodules=dirty",
]);

/** The revision arguments for a range: `<base> <head>`, or `<base>` for the working tree. */
export function rangeArgs(range: RangeInfo): string[] {
  const revs = range.head === WORKTREE ? [range.base] : [range.base, range.head];
  return ["--end-of-options", ...revs, "--"];
}

function gitFailed(what: string): (stderr: string) => WouldfailError {
  return (stderr) =>
    new WouldfailError(
      "WF-E401",
      // split() always yields a first element, so `||` is what catches an empty stderr.
      `internal error: git ${what} failed (${stderr.trim().split("\n")[0] || "no output"})`,
    );
}

const STATUS: Readonly<Record<string, DiffStatus>> = {
  A: "added",
  M: "modified",
  R: "renamed",
  D: "deleted",
  T: "type-changed",
};

function mismatch(what: string): never {
  throw new WouldfailError(
    "WF-E401",
    `internal error: git diff output disagrees (${what}); refusing to guess the scope`,
  );
}

/** Patch sections per raw entry, paired by path. A type change has two sections for one path. */
function pairSections(raw: RawEntry[], patch: PatchSection[]): number[][] {
  const byPath = new Map<string, number>();
  raw.forEach((entry, i) => {
    byPath.set(entry.path, i);
  });
  const lines: number[][] = raw.map(() => []);
  const seen = raw.map(() => false);
  for (const section of patch) {
    const key = section.path ?? section.oldPath;
    const index = key === null ? undefined : byPath.get(key);
    if (index === undefined) {
      mismatch("a patch section matches no changed path");
    }
    seen[index] = true;
    // `index` comes from `byPath`, built over `raw`, so `lines[index]` always exists.
    appendAll(lines[index] as number[], section.added);
  }
  if (seen.some((s) => !s)) {
    mismatch("a changed path has no patch section");
  }
  return lines.map((l) => [...new Set(l)].sort((a, b) => a - b));
}

function zip(raw: RawEntry[], numstat: NumstatEntry[], patch: PatchSection[]): DiffFile[] {
  if (raw.length !== numstat.length) {
    mismatch(`${raw.length} raw and ${numstat.length} numstat entries`);
  }
  const added = pairSections(raw, patch);
  return raw.map((entry, i) => {
    const stat = numstat[i];
    const status = STATUS[entry.status];
    if (stat === undefined || status === undefined) {
      return mismatch(`unexpected status ${entry.status}`);
    }
    if (stat.path !== entry.path) {
      mismatch("numstat and raw paths");
    }
    const deleted = status === "deleted";
    // A type change to a symlink or gitlink keeps only the new side's lines.
    // pairSections returns one entry per raw entry, so added[i] always exists.
    const newSide = deleted ? [] : (added[i] as number[]);
    return {
      path: entry.path,
      oldPath: entry.oldPath,
      status,
      mode: deleted ? entry.oldMode : entry.newMode,
      // numstat still prints `-\t-` for a `binary` attribute even with `--text`; binary is
      // decided by content in markBinaryByContent (R-WD1), so the marker is not trusted here.
      binary: false,
      changedLines: newSide,
      untracked: false,
      invalidPath:
        !isSafeRepoPath(entry.path) || (entry.oldPath !== null && !isSafeRepoPath(entry.oldPath)),
    };
  });
}

/** Pure: builds DiffFile entries from the three outputs. Exposed for parser tests and fuzzing. */
export function buildDiffFiles(raw: Buffer, numstat: Buffer, patch: Buffer): DiffFile[] {
  return zip(parseRawZ(raw), parseNumstatZ(numstat), parsePatch(patch));
}

/** Lines of a file: an empty file has 0; a final line without a newline still counts. */
export function countLines(bytes: Buffer): number {
  if (bytes.length === 0) {
    return 0;
  }
  let count = 0;
  for (const byte of bytes) {
    if (byte === 10) {
      count++;
    }
  }
  return bytes[bytes.length - 1] === 10 ? count : count + 1;
}

/** Git's own heuristic: a NUL byte in the first 8000 bytes means binary. */
export function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

function untrackedEntry(root: string, path: string, fs: FsPort): DiffFile {
  const base: Omit<DiffFile, "mode" | "binary" | "changedLines"> = {
    path: path.endsWith("/") ? path.slice(0, -1) : path,
    oldPath: null,
    status: "added",
    untracked: true,
    invalidPath: !isSafeRepoPath(path.endsWith("/") ? path.slice(0, -1) : path),
  };
  if (base.invalidPath) {
    return { ...base, mode: null, binary: false, changedLines: [] };
  }
  if (path.endsWith("/")) {
    // A nested repository: git lists it as a directory and never looks inside.
    return { ...base, mode: "160000", binary: false, changedLines: [] };
  }
  const full = joinRepo(root, path);
  const stat = fs.lstat(full);
  if (stat?.kind === "symlink") {
    return { ...base, mode: "120000", binary: false, changedLines: [] };
  }
  const real = fs.realpath(full);
  const bytes =
    stat?.kind === "file" && real !== null && real.startsWith(`${fs.realpath(root) ?? root}/`)
      ? fs.readFile(full)
      : null;
  if (bytes === null) {
    return { ...base, invalidPath: true, mode: null, binary: false, changedLines: [] };
  }
  // bytes are only read when stat is a regular file, so stat is set here.
  const mode = (stat as FileStat).mode & 0o111 ? "100755" : "100644";
  if (looksBinary(bytes)) {
    return { ...base, mode, binary: true, changedLines: [] };
  }
  return {
    ...base,
    mode,
    binary: false,
    changedLines: Array.from({ length: countLines(bytes) }, (_, i) => i + 1),
  };
}

function headBytes(input: CollectDiffInput, paths: readonly string[]): Map<string, Buffer> {
  const { range, fs, root } = input;
  if (range.head !== WORKTREE) {
    return blobsAt(input.git, range.head, paths);
  }
  const out = new Map<string, Buffer>();
  for (const path of paths) {
    const full = joinRepo(root, path);
    const bytes = fs.lstat(full)?.kind === "file" ? fs.readFile(full) : null;
    if (bytes !== null) {
      out.set(path, bytes);
    }
  }
  return out;
}

function blobsAt(git: Git, commit: string, paths: readonly string[]): Map<string, Buffer> {
  const entries = lsTree(git, commit, paths);
  const blobs = readBlobs(
    git,
    [...entries.values()].filter((e) => e.type === "blob").map((e) => e.sha),
  );
  const out = new Map<string, Buffer>();
  for (const [path, entry] of entries) {
    const bytes = blobs.get(entry.sha);
    if (bytes !== undefined) {
      out.set(path, bytes);
    }
  }
  return out;
}

/** A NUL in the first 8,000 bytes of either side makes a file binary; attributes never do. */
function markBinaryByContent(files: DiffFile[], input: CollectDiffInput): DiffFile[] {
  const regular = files.filter(
    (f) => !f.invalidPath && f.status !== "deleted" && f.mode !== "120000" && f.mode !== "160000",
  );
  const head = headBytes(
    input,
    regular.map((f) => f.path),
  );
  const base = blobsAt(
    input.git,
    input.range.base,
    regular.filter((f) => f.status !== "added").map((f) => f.oldPath ?? f.path),
  );
  return files.map((file) => {
    if (!regular.includes(file)) {
      return file;
    }
    const before = base.get(file.oldPath ?? file.path);
    const after = head.get(file.path);
    const binary =
      (after !== undefined && looksBinary(after)) || (before !== undefined && looksBinary(before));
    return binary ? { ...file, binary: true, changedLines: [] } : { ...file, binary: false };
  });
}

export interface CollectDiffInput {
  readonly git: Git;
  readonly fs: FsPort;
  readonly root: string;
  readonly range: RangeInfo;
  readonly logger: Logger;
}

/** Runs git and returns every changed path for the range, sorted byte-wise by path. */
export function collectDiff(input: CollectDiffInput): DiffFile[] {
  const { git, range } = input;
  const revs = rangeArgs(range);
  const raw = git.ok(["diff", ...DIFF_OPTIONS, "--raw", "-z", ...revs], gitFailed("diff --raw"));
  const numstat = git.ok(
    ["diff", ...DIFF_OPTIONS, "--text", "--numstat", "-z", ...revs],
    gitFailed("diff --numstat"),
  );
  const patch = git.ok(
    [
      "diff",
      ...DIFF_OPTIONS,
      "--text",
      "--unified=0",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      ...revs,
    ],
    gitFailed("diff"),
  );
  // R-WD1: `--text` above ignores `binary`/`-diff` attributes the change may have added; binary
  // is decided here from the bytes of either side instead.
  const files = markBinaryByContent(buildDiffFiles(raw, numstat, patch), input);
  if (range.head === WORKTREE) {
    const others = git.ok(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      gitFailed("ls-files"),
    );
    const tracked = new Set(files.map((f) => f.path));
    for (const path of others.toString("utf8").split("\0")) {
      if (path.length > 0 && !tracked.has(path)) {
        files.push(untrackedEntry(input.root, path, input.fs));
      }
    }
  }
  files.sort((a, b) => comparePaths(a.path, b.path));
  input.logger.event("diff.parsed", {
    files: files.length,
    lines: files.reduce((n, f) => n + f.changedLines.length, 0),
    untracked: files.filter((f) => f.untracked).length,
    deleted: files.filter((f) => f.status === "deleted").length,
  });
  return files;
}

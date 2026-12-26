/**
 * Writing mutants into a sandbox (02 §2.5, SEC-20, spike S9, TC-EXE-009, P4-D16, PE-16).
 *
 * 1. Every path component inside the sandbox is checked with `lstat`; a symlink anywhere on the
 *    way, or as the target, is refused.
 * 2. Callers stage the bytes a run needs (`write`). Right before every run (`refresh`) EVERY
 *    mutable file, mutated or not, is replaced: its bytes go to `<dir>/.<rand>.tmp`, whose mtime
 *    is set, and that file is renamed over the target. Never in place: a test could swap a sandbox
 *    file for a hardlink to a real file, and an in-place write would go through it. The files go
 *    in a fresh CSPRNG order, all with one shared mtime, so mtime, ctime, birthtime and inode look
 *    new on all of them alike and tell no run apart.
 * 3. Every mutable file also gets a trailing comment of CSPRNG length (uniform over the lengths
 *    the format can take in 0 to 4096 bytes, fresh per file per run), because canary edits have
 *    fixed lengths and `stat().size` would reveal them. Offsets are computed on the original; the
 *    padding goes after the last line (or before a final `sourceMappingURL` line), so lines,
 *    columns and hits do not move.
 * 4. Nothing is written after a run: the next run's batch replaces every mutable file anyway, so
 *    each run costs one batch. What reads a mutable file's seeded bytes between runs asks the
 *    writer (`original`), never the disk, which holds the last run's padded bytes.
 * 5. mtime = max(ceil(now), last + 1) in whole seconds, `last` starting at the newest seeded
 *    mtime: strictly newer than the sandbox's last batch, so neither jest's
 *    file map nor CPython (which key on mtime) can serve stale code, and no further ahead of the
 *    clock than that needs (S9).
 * 6. All bytes of a batch are computed before its first write.
 */
import { randomInt as cryptoRandomInt } from "node:crypto";
import { isSafeRepoPath, joinRepo } from "../core/paths.ts";
import type { TreeFs } from "../core/ports.ts";
import { type Manifest, remember } from "./seed.ts";

export class UnsafeSandboxPath extends Error {
  readonly path: string;
  constructor(path: string, why: string) {
    super(`refused to write ${path}: ${why}`);
    this.path = path;
  }
}

/** Throws unless every component of `rel` under `dir` is a real directory and the target a file. */
function checkComponents(fs: TreeFs, dir: string, rel: string): void {
  if (!isSafeRepoPath(rel)) {
    throw new UnsafeSandboxPath(rel, "not a safe repo path");
  }
  if (fs.lstat(dir)?.kind !== "dir") {
    throw new UnsafeSandboxPath(rel, "the sandbox is not a directory");
  }
  const parts = rel.split("/");
  let current = dir;
  for (const [index, part] of parts.entries()) {
    current = joinRepo(current, part);
    const stat = fs.lstat(current);
    const last = index === parts.length - 1;
    if (stat === null) {
      throw new UnsafeSandboxPath(rel, `${parts.slice(0, index + 1).join("/")} is missing`);
    }
    if (!last && stat.kind !== "dir") {
      throw new UnsafeSandboxPath(rel, `${parts.slice(0, index + 1).join("/")} is not a directory`);
    }
    if (last && stat.kind !== "file") {
      throw new UnsafeSandboxPath(rel, "the target is not a regular file");
    }
  }
}

/** The most padding a file gets, in bytes (P4-D16 extended). */
export const MAX_PADDING = 4096;
/** The longest padding line, without its line ending. */
const MAX_LINE = 79;
/** The one character padding lines are filled with: never a word, so never a directive. */
const FILL = "-";

const SLASH = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const HASH = new Set([".py", ".pyi"]);

/** The line comment a file's padding uses, or null when its kind takes none. */
export function commentPrefix(rel: string): "//" | "#" | null {
  const dot = rel.lastIndexOf(".");
  const ext = dot > rel.lastIndexOf("/") ? rel.slice(dot).toLowerCase() : "";
  return SLASH.has(ext) ? "//" : HASH.has(ext) ? "#" : null;
}

interface PadShape {
  /** The file's own line ending. */
  readonly eol: string;
  /** Bytes the padding adds before any comment line: the final newline the file lacks. */
  readonly lead: number;
  /** The shortest comment line, line ending included. */
  readonly minLine: number;
}

function shapeOf(bytes: Buffer, prefix: string): PadShape {
  const lf = bytes.lastIndexOf(0x0a);
  const eol = lf > 0 && bytes[lf - 1] === 0x0d ? "\r\n" : "\n";
  // An empty file has no last line to end: its padding starts on line 1.
  const endsWithEol = bytes.length === 0 || bytes[bytes.length - 1] === 0x0a;
  return { eol, lead: endsWithEol ? 0 : eol.length, minLine: prefix.length + eol.length };
}

/**
 * The padding lengths in [0, MAX_PADDING] the format can take, in order: 0 (none), `lead` alone
 * (only the missing final newline) when the file lacks one, then every length from one comment
 * line up. The few lengths between are impossible, because a comment line has a minimum size:
 * at most 4 of the 4097 values never occur, all under 6 bytes (accepted, PLAN P4-D16).
 */
export function paddingLengths(
  bytes: Buffer,
  rel: string,
): { count: number; at(i: number): number } {
  const prefix = commentPrefix(rel);
  if (prefix === null) {
    return { count: 1, at: () => 0 };
  }
  const { lead, minLine } = shapeOf(bytes, prefix);
  const singles = lead > 0 ? [0, lead] : [0];
  const from = lead + minLine;
  return {
    count: singles.length + MAX_PADDING - from + 1,
    at: (i) => (i < singles.length ? (singles[i] as number) : from + i - singles.length),
  };
}

/** Comment lines totalling `bytes` bytes, each between `min` and `max` bytes, as even as can be. */
function commentLines(total: number, prefix: string, eol: string): string {
  if (total === 0) {
    return "";
  }
  const max = MAX_LINE + eol.length;
  const n = Math.ceil(total / max);
  const base = Math.floor(total / n);
  const extra = total % n;
  let out = "";
  for (let i = 0; i < n; i++) {
    const size = base + (i < extra ? 1 : 0);
    out += `${prefix}${FILL.repeat(size - prefix.length - eol.length)}${eol}`;
  }
  return out;
}

const SOURCE_URL = /^\/\/[#@] source(?:Mapping)?URL=/;

/**
 * `bytes` with `length` bytes of padding: comment lines after the last line, starting on a new
 * line, or before a final `//# sourceMappingURL=` / `//# sourceURL=` line. `length` must be one
 * of `paddingLengths`. Exactly one final newline in the file's own line ending, unless `length`
 * is 0 (the file is left as it is).
 */
export function padded(bytes: Buffer, rel: string, length: number): Buffer {
  const prefix = commentPrefix(rel);
  if (length === 0 || prefix === null) {
    return bytes;
  }
  const { eol, lead, minLine } = shapeOf(bytes, prefix);
  const body = length - lead;
  if (body < 0 || (body > 0 && body < minLine) || length > MAX_PADDING) {
    throw new Error(`padding of ${length} bytes is not a length ${rel} can take`);
  }
  const lines = commentLines(body, prefix, eol);
  const end = lead === 0 ? bytes.length - eol.length : bytes.length;
  const start = bytes.lastIndexOf(0x0a, end - 1) + 1;
  const last = bytes.subarray(start, end).toString("latin1");
  if (prefix === "//" && SOURCE_URL.test(last)) {
    const tail = bytes.subarray(start);
    return Buffer.concat([
      bytes.subarray(0, start),
      Buffer.from(lines, "latin1"),
      tail,
      Buffer.from(lead === 0 ? "" : eol, "latin1"),
    ]);
  }
  return Buffer.concat([
    bytes,
    Buffer.from(lead === 0 ? "" : eol, "latin1"),
    Buffer.from(lines, "latin1"),
  ]);
}

export interface WriterDeps {
  readonly fs: TreeFs;
  /** The sandbox working directory. */
  readonly dir: string;
  /** Every repo-relative file any run may write (mutated files, the text canary's included). */
  readonly mutable: readonly string[];
  /** The newest mtime among the seeded mutable files, in seconds. */
  readonly maxOriginalMtimeSec: number;
  /** The sandbox's manifest: every batch records what it wrote. */
  readonly manifest: Manifest;
  /** Fresh random temp-name part. */
  readonly random: () => string;
  /** CSPRNG integer in [0, max). */
  readonly randomInt?: (max: number) => number;
  /** Wall clock in ms. */
  readonly nowMs?: () => number;
}

export class SandboxWriter {
  readonly #deps: WriterDeps;
  readonly #randomInt: (max: number) => number;
  readonly #nowMs: () => number;
  /** The seeded bytes of every mutable file, read once. */
  readonly #originals = new Map<string, Buffer>();
  /** What the next run gets in place of the original. */
  readonly #staged = new Map<string, Buffer>();
  #last: number;
  #batches = 0;
  /** The first mutable file that could not be read safely: every batch refuses to run. */
  #refused: UnsafeSandboxPath | null = null;

  constructor(deps: WriterDeps) {
    this.#deps = deps;
    this.#randomInt = deps.randomInt ?? ((max) => cryptoRandomInt(max));
    this.#nowMs = deps.nowMs ?? Date.now;
    this.#last = Math.ceil(deps.maxOriginalMtimeSec);
    for (const rel of new Set(deps.mutable)) {
      try {
        // Nothing is read through a symlink: such a file is refused at the first batch.
        checkComponents(deps.fs, deps.dir, rel);
      } catch (error: unknown) {
        if (error instanceof UnsafeSandboxPath) {
          this.#refused ??= error;
          continue;
        }
        throw error;
      }
      this.#originals.set(rel, deps.fs.readFile(joinRepo(deps.dir, rel)) ?? Buffer.alloc(0));
    }
  }

  /** The seeded, unpadded bytes of a mutable file. */
  original(rel: string): Buffer | undefined {
    return this.#originals.get(rel);
  }

  /** The mtime the next batch gets: max(ceil(now), last + 1). */
  nextMtime(): number {
    return Math.max(Math.ceil(this.#nowMs() / 1000), this.#last + 1);
  }

  /** Write batches so far, one per run. */
  get writes(): number {
    return this.#batches;
  }

  /** Stages `bytes` for `rel` for the next run; the bytes reach the file at `refresh`. */
  write(rel: string, bytes: Buffer): void {
    if (this.#refused !== null) {
      throw this.#refused;
    }
    if (!this.#originals.has(rel)) {
      throw new UnsafeSandboxPath(rel, "not one of the sandbox's mutable files");
    }
    if (bytes.equals(this.#originals.get(rel) as Buffer)) {
      this.#staged.delete(rel);
    } else {
      this.#staged.set(rel, bytes);
    }
  }

  /** Right before a run: every mutable file, staged bytes or original, padded, in one batch. */
  refresh(): void {
    const files = [...this.#originals].map(([rel, original]) => {
      const bytes = this.#staged.get(rel) ?? original;
      const lengths = paddingLengths(bytes, rel);
      return { rel, bytes: padded(bytes, rel, lengths.at(this.#randomInt(lengths.count))) };
    });
    // A run gets what was staged for it and nothing later: the stage is emptied here.
    this.#staged.clear();
    this.#batch(files);
  }

  #batch(files: { rel: string; bytes: Buffer }[]): void {
    if (this.#refused !== null) {
      throw this.#refused;
    }
    const { fs, dir } = this.#deps;
    // Fisher-Yates with the CSPRNG: a fresh order every batch.
    for (let i = files.length - 1; i > 0; i--) {
      const j = this.#randomInt(i + 1);
      [files[i], files[j]] = [
        files[j] as (typeof files)[number],
        files[i] as (typeof files)[number],
      ];
    }
    const mtime = this.nextMtime();
    this.#last = mtime;
    this.#batches++;
    for (const { rel } of files) {
      checkComponents(fs, dir, rel);
    }
    for (const { rel, bytes } of files) {
      const target = joinRepo(dir, rel);
      const temp = `${target.slice(0, target.lastIndexOf("/") + 1)}.${this.#deps.random()}.tmp`;
      if (fs.lstat(temp) !== null) {
        throw new UnsafeSandboxPath(rel, "the temp name exists");
      }
      fs.writeFile(temp, bytes);
      try {
        fs.utimes(temp, mtime);
        fs.rename(temp, target);
      } catch (error: unknown) {
        fs.remove(temp);
        throw error;
      }
      remember(fs, dir, rel, this.#deps.manifest);
    }
  }
}

/** The newest mtime among `paths` under `dir`, in seconds (0 when none). */
export function maxMtimeSec(fs: TreeFs, dir: string, paths: readonly string[]): number {
  let max = 0;
  for (const rel of paths) {
    const stat = fs.lstatFull(joinRepo(dir, rel));
    if (stat !== null && stat.kind === "file") {
      max = Math.max(max, stat.mtimeMs / 1000);
    }
  }
  return max;
}

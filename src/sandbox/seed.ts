/**
 * Seeding one sandbox (02 §2.5 steps 1-4, 6; SEC-21, SEC-22, SEC-43; premortem M1, M2, M9).
 *
 * - Files: exactly the list the caller passes (`git ls-files --cached --others
 *   --exclude-standard`), cloned (reflink or copy, never a hardlink). Paths that fail SEC-20
 *   validation are never copied.
 * - Symlinks are recreated as symlinks. Every target is resolved against the link's location in
 *   the **original** tree (M2): a target inside the repo points at the sandbox's own copy, a
 *   target outside it is written as the absolute original target. Nothing resolves relative to
 *   the sandbox's parent.
 * - `node_modules` (root and per package) is a real directory of symlinks to the originals; a
 *   workspace package link points at the sandbox's copy, and its gitignored `dist`/`build`/`lib`
 *   are linked to the originals. Dot-entries other than the package manager's own metadata start
 *   absent (tool caches stay private, M9).
 * - `.git` is never copied.
 *
 * The seed is recorded in a manifest so the sandbox can be checked and repaired after every run
 * (M1).
 */
import { isSafeRepoPath } from "../core/paths.ts";
import type { TreeFs } from "../core/ports.ts";

/** SEC-34 / 02 §2.5 step 6. */
export const MAX_SEED_FILES = 200_000;
export const MAX_SEED_BYTES = 2 * 1024 ** 3;

/** node_modules dot-entries mirrored from the original (premortem M9). */
const KEPT_DOT_ENTRIES = new Set([
  ".bin",
  ".pnpm",
  ".modules.yaml",
  ".package-lock.json",
  ".yarn-state.yml",
]);
const BUILD_OUTPUTS = ["dist", "build", "lib"];

export interface ManifestEntry {
  readonly kind: "file" | "dir" | "symlink";
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
  /** Symlink target as written. */
  readonly target?: string;
}

/** Repo-relative path → what the sandbox held right after seeding. */
export type Manifest = Map<string, ManifestEntry>;

export interface SeedInput {
  readonly fs: TreeFs;
  /** Realpath of the user's repo root. */
  readonly repo: string;
  /** The sandbox working directory (empty). */
  readonly dir: string;
  /** Repo-relative paths to copy. */
  readonly files: readonly string[];
  /** The file cap; `MAX_SEED_FILES` unless a test build lowers it. */
  readonly maxFiles?: number;
}

export interface SeedResult {
  readonly files: number;
  readonly bytes: number;
  /** Paths not copied: unsafe (SEC-20), vanished, or not a regular file or symlink. */
  readonly skipped: readonly string[];
  /** Symlinks this seed created (unlinked first at cleanup, 02 §2.5). */
  readonly links: readonly string[];
}

export class SeedTooLarge extends Error {
  readonly files: number;
  readonly bytes: number;
  constructor(files: number, bytes: number) {
    super(`the sandbox seed has ${files} files and ${bytes} bytes`);
    this.files = files;
    this.bytes = bytes;
  }
}

function parentOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

/** Normalises a POSIX path with `.` and `..` segments; null when it climbs above `/`. */
export function normalizeAbs(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (out.length === 0) {
        return null;
      }
      out.pop();
      continue;
    }
    out.push(part);
  }
  return `/${out.join("/")}`;
}

/**
 * Where a symlink at `linkRel` (repo-relative) with `target` should point in the sandbox
 * (premortem M2, N-PM-16): inside the repo → the sandbox's copy of that path; outside → the
 * absolute original target.
 */
export function sandboxLinkTarget(
  repo: string,
  dir: string,
  linkRel: string,
  target: string,
): string {
  return mapLinkTarget(repo, dir, `${repo}/${parentOf(linkRel)}`.replace(/\/$/, ""), target);
}

/** The same, for a link that lives in the absolute directory `base` (a linked node_modules). */
export function mapLinkTarget(repo: string, dir: string, base: string, target: string): string {
  const resolved = normalizeAbs(target.startsWith("/") ? target : `${base}/${target}`);
  if (resolved === null) {
    return target.startsWith("/") ? target : "/";
  }
  if (resolved === repo) {
    return dir;
  }
  if (resolved.startsWith(`${repo}/`)) {
    return `${dir}/${resolved.slice(repo.length + 1)}`;
  }
  return resolved;
}

function ensureDir(fs: TreeFs, dir: string, rel: string, manifest: Manifest): boolean {
  if (rel === "") {
    return true;
  }
  let current = "";
  for (const part of rel.split("/")) {
    current = current === "" ? part : `${current}/${part}`;
    const full = `${dir}/${current}`;
    const stat = fs.lstat(full);
    if (stat === null) {
      fs.mkdirp(full);
      const made = fs.lstatFull(full);
      if (made === null) {
        return false;
      }
      manifest.set(current, { kind: "dir", size: 0, mtimeMs: 0, ino: made.ino });
    } else if (stat.kind !== "dir") {
      return false;
    }
  }
  return true;
}

function record(fs: TreeFs, full: string): ManifestEntry | null {
  const stat = fs.lstatFull(full);
  if (stat === null || stat.kind === "other") {
    return null;
  }
  if (stat.kind === "symlink") {
    const target = fs.readlink(full);
    return {
      kind: "symlink",
      size: 0,
      mtimeMs: 0,
      ino: stat.ino,
      ...(target === null ? {} : { target }),
    };
  }
  return { kind: stat.kind, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
}

/** Copies one repo path into the sandbox; returns false when it was skipped. */
export function copyEntry(
  input: Pick<SeedInput, "fs" | "repo" | "dir">,
  rel: string,
  manifest: Manifest,
  links: string[],
): { copied: boolean; bytes: number } {
  const { fs, repo, dir } = input;
  if (!isSafeRepoPath(rel) || !ensureDir(fs, dir, parentOf(rel), manifest)) {
    return { copied: false, bytes: 0 };
  }
  const from = `${repo}/${rel}`;
  const to = `${dir}/${rel}`;
  const stat = fs.lstat(from);
  if (stat === null || fs.lstat(to) !== null) {
    return { copied: false, bytes: 0 };
  }
  if (stat.kind === "symlink") {
    const target = fs.readlink(from);
    if (target === null) {
      return { copied: false, bytes: 0 };
    }
    fs.symlink(sandboxLinkTarget(repo, dir, rel, target), to);
    links.push(to);
  } else if (stat.kind === "file") {
    fs.cloneFile(from, to);
  } else {
    return { copied: false, bytes: 0 };
  }
  const entry = record(fs, to);
  if (entry === null) {
    return { copied: false, bytes: 0 };
  }
  manifest.set(rel, entry);
  return { copied: true, bytes: stat.kind === "file" ? stat.size : 0 };
}

/** Seeds `dir` from `files`. Throws SeedTooLarge past the caps (the caller classifies it). */
export function seedFiles(input: SeedInput, manifest: Manifest): SeedResult {
  const { fs, repo } = input;
  let bytes = 0;
  let files = 0;
  for (const rel of input.files) {
    if (isSafeRepoPath(rel)) {
      bytes += fs.lstat(`${repo}/${rel}`)?.size ?? 0;
    }
  }
  if (input.files.length > (input.maxFiles ?? MAX_SEED_FILES) || bytes > MAX_SEED_BYTES) {
    throw new SeedTooLarge(input.files.length, bytes);
  }
  const skipped: string[] = [];
  const links: string[] = [];
  bytes = 0;
  for (const rel of input.files) {
    const result = copyEntry(input, rel, manifest, links);
    if (result.copied) {
      files++;
      bytes += result.bytes;
    } else {
      skipped.push(rel);
    }
  }
  return { files, bytes, skipped, links };
}

/**
 * Directories whose `node_modules` is mirrored: the repo root and every directory holding a
 * `package.json` in the seed list.
 */
export function packageDirs(files: readonly string[]): string[] {
  const dirs = new Set<string>([""]);
  for (const rel of files) {
    if (rel === "package.json" || rel.endsWith("/package.json")) {
      const parent = parentOf(rel);
      if (!parent.split("/").includes("node_modules")) {
        dirs.add(parent);
      }
    }
  }
  return [...dirs].sort();
}

/**
 * Mirrors `<pkg>/node_modules` for every package dir (02 §2.5 step 2-3). Returns the symlinks
 * created. A workspace package reached through a link gets its gitignored build outputs linked
 * to the originals.
 */
export function mirrorNodeModules(
  input: Pick<SeedInput, "fs" | "repo" | "dir">,
  pkgDirs: readonly string[],
  manifest: Manifest,
): string[] {
  const { fs, repo, dir } = input;
  const links: string[] = [];
  const workspaces = new Set<string>();
  const mirror = (rel: string, real: string) => {
    if (!ensureDir(fs, dir, rel, manifest)) {
      return;
    }
    for (const name of fs.readdir(real).sort()) {
      if (name.startsWith(".") && !KEPT_DOT_ENTRIES.has(name)) {
        continue;
      }
      const childRel = `${rel}/${name}`;
      const from = `${real}/${name}`;
      const to = `${dir}/${childRel}`;
      const stat = fs.lstat(from);
      if (stat === null || fs.lstat(to) !== null) {
        continue;
      }
      if (name.startsWith("@") && stat.kind === "dir") {
        mirror(childRel, from);
        continue;
      }
      let target = from;
      if (stat.kind === "symlink") {
        const link = fs.readlink(from);
        if (link === null) {
          continue;
        }
        target = mapLinkTarget(repo, dir, real, link);
        const resolved = target.startsWith(`${dir}/`) ? target.slice(dir.length + 1) : null;
        if (resolved !== null && !resolved.split("/").includes("node_modules")) {
          workspaces.add(resolved);
        }
      }
      fs.symlink(target, to);
      links.push(to);
      const entry = record(fs, to);
      if (entry !== null) {
        manifest.set(childRel, entry);
      }
    }
  };
  for (const pkg of pkgDirs) {
    const rel = pkg === "" ? "node_modules" : `${pkg}/node_modules`;
    // A node_modules that is itself a symlink (a shared install) is mirrored from its target, so
    // tool caches still land in the sandbox, never in the shared directory.
    const real = fs.realpath(`${repo}/${rel}`);
    if (real !== null && fs.lstat(real)?.kind === "dir") {
      // TC-CLN-014: a `node_modules` symlink that seeding copied (tracked, or untracked and not
      // ignored) would let tests write into the shared install; it is replaced by the mirror.
      if (fs.lstat(`${dir}/${rel}`)?.kind === "symlink") {
        fs.remove(`${dir}/${rel}`);
        manifest.delete(rel);
      }
      mirror(rel, real);
    }
  }
  for (const ws of [...workspaces].sort()) {
    for (const out of BUILD_OUTPUTS) {
      const rel = `${ws}/${out}`;
      if (fs.lstat(`${repo}/${rel}`)?.kind === "dir" && fs.lstat(`${dir}/${rel}`) === null) {
        if (fs.lstat(`${dir}/${ws}`)?.kind === "dir") {
          fs.symlink(`${repo}/${rel}`, `${dir}/${rel}`);
          links.push(`${dir}/${rel}`);
          const entry = record(fs, `${dir}/${rel}`);
          if (entry !== null) {
            manifest.set(rel, entry);
          }
        }
      }
    }
  }
  return links;
}

/** Records the current state of `rel` in the manifest (after materialisation or a restore). */
export function remember(fs: TreeFs, dir: string, rel: string, manifest: Manifest): void {
  const entry = record(fs, `${dir}/${rel}`);
  if (entry === null) {
    manifest.delete(rel);
  } else {
    manifest.set(rel, entry);
  }
}

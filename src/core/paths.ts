/**
 * SEC-20 path validation for every repo-relative path that comes from git, a report or an
 * artifact. A path that fails is reported as `skipped: invalid-path` and never opened.
 */

export type PathProblem =
  | "empty"
  | "nul"
  | "absolute"
  | "drive"
  | "dot-dot"
  | "git-dir"
  | "too-long"
  | "not-utf8";

const MAX_PATH = 4096;

/** Returns why `path` is unsafe as a repo-relative POSIX path, or `null` when it is fine. */
export function pathProblem(path: string): PathProblem | null {
  if (path.length === 0) {
    return "empty";
  }
  if (path.length > MAX_PATH) {
    return "too-long";
  }
  if (path.includes("\0")) {
    return "nul";
  }
  if (path.includes("�")) {
    return "not-utf8";
  }
  if (path.startsWith("/") || path.startsWith("\\")) {
    return "absolute";
  }
  if (/^[A-Za-z]:/.test(path)) {
    return "drive";
  }
  // Git paths are POSIX, but a backslash segment could act as a separator on Windows.
  const segments = path.split(/[/\\]/);
  if (segments.some((s) => s === "..")) {
    return "dot-dot";
  }
  if (segments.some((s) => s.toLowerCase().replace(/[. ]+$/, "") === ".git")) {
    return "git-dir";
  }
  return null;
}

export function isSafeRepoPath(path: string): boolean {
  return pathProblem(path) === null;
}

/** Byte-wise (UTF-8) ordering, the order git and the report use for paths. */
export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Joins a repo root and a validated repo-relative path. */
export function joinRepo(root: string, path: string): string {
  return root.endsWith("/") ? `${root}${path}` : `${root}/${path}`;
}

/**
 * The working-tree guard (02 §2.5, FR-20, SEC-21, SEC-22, TC-EXE-044, TC-SEC-034). Before the
 * run it hashes every changed file and `.git/config`, `.git/hooks/*` and `.git/info/attributes`
 * (read through a `.git` file indirection: the caller passes the resolved git dir); after the run
 * it hashes them again. Any difference is an integrity violation (WF-E402), reported by path
 * class only, never by content.
 */
import { sha256Hex } from "../core/hash.ts";
import { isSafeRepoPath, joinRepo } from "../core/paths.ts";
import type { TreeFs } from "../core/ports.ts";

export type GuardSnapshot = ReadonlyMap<string, string>;

function hashOf(fs: TreeFs, path: string): string {
  const stat = fs.lstat(path);
  if (stat === null) {
    return "missing";
  }
  if (stat.kind === "symlink") {
    return `link:${fs.readlink(path) ?? ""}`;
  }
  if (stat.kind !== "file") {
    return stat.kind;
  }
  const bytes = fs.readFile(path);
  return bytes === null ? "missing" : sha256Hex(bytes);
}

/** Hashes the guarded set. Keys are `tree:<rel>` and `git:<rel>`. */
export function snapshotGuard(
  fs: TreeFs,
  repo: string,
  gitDir: string,
  changed: readonly string[],
): GuardSnapshot {
  const out = new Map<string, string>();
  for (const rel of changed) {
    if (isSafeRepoPath(rel)) {
      out.set(`tree:${rel}`, hashOf(fs, joinRepo(repo, rel)));
    }
  }
  out.set("git:config", hashOf(fs, `${gitDir}/config`));
  out.set("git:info/attributes", hashOf(fs, `${gitDir}/info/attributes`));
  for (const name of fs.readdir(`${gitDir}/hooks`).sort()) {
    out.set(`git:hooks/${name}`, hashOf(fs, `${gitDir}/hooks/${name}`));
  }
  return out;
}

/** The guarded keys whose state differs, sorted; an added hook counts too. */
export function guardDiff(before: GuardSnapshot, after: GuardSnapshot): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).sort();
}

/** One line naming the classes of what changed, for the WF-E402 message. */
export function describeGuardDiff(keys: readonly string[]): string {
  const tree = keys.filter((k) => k.startsWith("tree:")).length;
  const git = keys.filter((k) => k.startsWith("git:")).map((k) => k.slice(4));
  const parts: string[] = [];
  if (tree > 0) {
    parts.push(`${tree} changed file(s) in your working tree`);
  }
  if (git.length > 0) {
    parts.push(`git metadata (${git.join(", ")})`);
  }
  return parts.join(" and ");
}

/**
 * The sandbox seed list (02 §2.5 step 1, SEC-21): tracked files plus untracked files that are
 * not ignored, exactly as `git ls-files -z --cached --others --exclude-standard` lists them.
 * Gitignored files (`.env`, build outputs, `node_modules`) are never in it.
 */
import { WouldfailError } from "../core/errors.ts";
import type { Git } from "./exec.ts";

export function seedList(git: Git): string[] {
  const stdout = git.ok(
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    (stderr) =>
      new WouldfailError("WF-E401", `internal error: git ls-files failed (${stderr.trim()})`),
  );
  const seen = new Set<string>();
  for (const path of stdout.toString("utf8").split("\0")) {
    if (path.length > 0) {
      seen.add(path);
    }
  }
  return [...seen].sort();
}

function listZ(git: Git, args: readonly string[]): string[] {
  const stdout = git.ok(
    ["ls-files", "-z", ...args],
    (stderr) =>
      new WouldfailError("WF-E401", `internal error: git ls-files failed (${stderr.trim()})`),
  );
  return stdout
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0);
}

/** Untracked, not-ignored files (they are in the seed; SEC-43 warns about `.env*` among them). */
export function untrackedList(git: Git): string[] {
  return listZ(git, ["--others", "--exclude-standard"]).sort();
}

/** Ignored untracked files, for `sandbox.copyIgnored` (SEC-43); the caller filters by glob. */
export function ignoredList(git: Git): string[] {
  return listZ(git, ["--others", "--ignored", "--exclude-standard"]).sort();
}

/**
 * `sandbox.git: true` (SEC-22, premortem m6): a fresh repo of the sandbox copy with one commit,
 * through the same hardened git (`core.hooksPath=/dev/null`, no fsmonitor, no filters).
 */
export function initSandboxRepo(git: Git): void {
  const fail = (stderr: string) =>
    new WouldfailError("WF-E308", `could not make the sandbox a git repo (${stderr.trim()})`);
  git.ok(["init", "-q"], fail);
  git.ok(["add", "-A"], fail);
  git.ok(
    [
      "-c",
      "user.name=sandbox",
      "-c",
      "user.email=sandbox@invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--no-verify",
      "-m",
      "sandbox",
    ],
    fail,
  );
}

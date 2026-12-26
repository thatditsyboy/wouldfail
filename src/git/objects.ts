/**
 * Partial clones ("Partial clones (WF-E329)", DECISIONS.md). A blobless or treeless clone keeps
 * some objects only on its promisor remote, and wouldfail's hardened git (`protocol.allow=never`,
 * `GIT_NO_LAZY_FETCH=1`) never downloads them. A git call that needs one fails; this module
 * decides from the repository's state, not from git's message text, whether that is the reason:
 * a partial clone is configured and an object the call needed is missing. Then the run stops
 * with WF-E329 (class repo), naming the command that lets git download what is missing.
 */
import { WouldfailError } from "../core/errors.ts";

/** The part of the git port this module uses (exec.ts's `Git`; kept structural to avoid a cycle). */
interface Git {
  run(args: readonly string[]): { readonly status: number; readonly stdout: Buffer };
}

/** True when this repository is configured as a partial clone (any promisor remote). */
export function isPartialClone(git: Git): boolean {
  const ext = git.run(["config", "--get", "extensions.partialclone"]);
  if (ext.status === 0 && ext.stdout.toString("utf8").trim() !== "") {
    return true;
  }
  const promisor = git.run(["config", "--get-regexp", "^remote\\..*\\.promisor$"]);
  return (
    promisor.status === 0 &&
    promisor.stdout
      .toString("utf8")
      .split("\n")
      .some((line) => /\strue$/i.test(line.trim()))
  );
}

/** The revisions a git argv names after `--end-of-options`, up to `--`. */
export function revisionsOf(args: readonly string[]): string[] {
  const at = args.indexOf("--end-of-options");
  if (at === -1) {
    return [];
  }
  const end = args.indexOf("--", at + 1);
  return args.slice(at + 1, end === -1 ? undefined : end).filter((r) => !r.startsWith("-"));
}

/**
 * Objects reachable from the trees of `revs` (no history walk) that are not in the local object
 * store. Commits that cannot be read count as missing too.
 */
export function missingObjects(git: Git, revs: readonly string[]): string[] {
  if (revs.length === 0) {
    return [];
  }
  const result = git.run(["rev-list", "--no-walk", "--objects", "--missing=print", ...revs]);
  if (result.status !== 0) {
    return [...revs];
  }
  return result.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line.startsWith("?"))
    .map((line) => line.slice(1).trim());
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * `rev` as the full commit sha wouldfail resolved itself, or null. The hint is a command people
 * paste into a shell, and a ref name can hold `;`, `$(...)` or backticks, so only a sha is printed.
 */
export function resolvedSha(git: Git, rev: string): string | null {
  const result = git.run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${rev}^{commit}`,
  ]);
  const sha = result.stdout.toString("utf8").trim();
  return result.status === 0 && FULL_SHA.test(sha) ? sha : null;
}

/**
 * The WF-E329 error. `shas` are full commit shas resolved by wouldfail (base, head); with fewer
 * than two the hint describes the step in words and prints no command.
 */
export function partialCloneError(shas: readonly string[], count: number | null): WouldfailError {
  const what = count === null ? "objects" : `${count} object${count === 1 ? "" : "s"}`;
  const command =
    shas.length >= 2 && shas.every((s) => FULL_SHA.test(s))
      ? `run \`git diff -M --stat ${shas[0]} ${shas[1]}\` once in your own shell`
      : "in your own shell, run `git diff -M --stat` once between the base and head commits you are checking";
  return new WouldfailError(
    "WF-E329",
    `this repository is a partial clone and is missing ${what} this check needs; wouldfail never downloads anything`,
    `${command}, so git downloads what is missing, then run wouldfail again`,
  );
}

/**
 * The error for a failed git call that reads objects: WF-E329 when the repository is a partial
 * clone and an object of the named revisions is missing (or the call named none and could not
 * read an object), otherwise `fallback`.
 */
export function objectFailure(
  git: Git,
  args: readonly string[],
  fallback: WouldfailError,
): WouldfailError {
  if (!isPartialClone(git)) {
    return fallback;
  }
  const revs = revisionsOf(args);
  if (revs.length === 0) {
    return partialCloneError([], null);
  }
  const missing = missingObjects(git, revs);
  if (missing.length === 0) {
    return fallback;
  }
  const shas = revs.map((r) => resolvedSha(git, r));
  return partialCloneError(shas.every((s) => s !== null) ? (shas as string[]) : [], missing.length);
}

/**
 * For calls whose failure is otherwise tolerated (a listing that may legitimately be empty):
 * throws WF-E329 when the failure is a partial clone missing an object of `args`' revisions.
 */
export function throwIfPartialCloneGap(git: Git, args: readonly string[]): void {
  const marker = new WouldfailError("WF-E401", "not a partial-clone gap");
  const error = objectFailure(git, args, marker);
  if (error !== marker) {
    throw error;
  }
}

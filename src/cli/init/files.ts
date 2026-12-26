/**
 * Planned file changes for `init` (FR-91, R13, SEC-20). Every target is a repo-relative path,
 * inspected with `lstat` before anything is written: a parent that is not a real directory (a
 * symlinked `.github` or `.claude`) or a target that is not a regular file is refused, so a write
 * can never land outside the repository. Writes go through core/safe-fs.ts, which checks again.
 */
import { isSafeRepoPath, joinRepo } from "../../core/paths.ts";
import type { FsPort } from "../../core/ports.ts";
import type { MergeResult } from "./merge.ts";

export type Outcome = "create" | "update" | "unchanged" | "exists";

export interface PlannedFile {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
  readonly outcome: Outcome;
}

export type Inspection =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly text: string }
  | { readonly kind: "unsafe"; readonly reason: string };

/** What is at `root/rel`, without following any symlink on the way. */
export function inspect(fs: FsPort, root: string, rel: string): Inspection {
  if (!isSafeRepoPath(rel)) {
    return { kind: "unsafe", reason: "not a safe repository path" };
  }
  const parts = rel.split("/");
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = joinRepo(current, part);
    const stat = fs.lstat(current);
    const shown = parts.slice(0, i + 1).join("/");
    if (stat === null) {
      return { kind: "absent" };
    }
    const last = i === parts.length - 1;
    if (stat.kind === "symlink") {
      return { kind: "unsafe", reason: `${shown} is a symlink; init never writes through one` };
    }
    if (!last && stat.kind !== "dir") {
      return { kind: "unsafe", reason: `${shown} is not a directory` };
    }
    if (last && stat.kind !== "file") {
      return { kind: "unsafe", reason: `${shown} is not a regular file` };
    }
  }
  const bytes = fs.readFile(current);
  return bytes === null ? { kind: "absent" } : { kind: "file", text: bytes.toString("utf8") };
}

export interface Planner {
  readonly files: PlannedFile[];
  readonly refusals: string[];
}

/** A whole file `init` owns: created, or replaced only with `--force`. */
export function planReplace(
  planner: Planner,
  ctx: { fs: FsPort; root: string; force: boolean },
  path: string,
  after: string,
): void {
  const found = inspect(ctx.fs, ctx.root, path);
  if (found.kind === "unsafe") {
    planner.refusals.push(`${path}: ${found.reason}`);
    return;
  }
  const before = found.kind === "file" ? found.text : null;
  const outcome: Outcome =
    before === null ? "create" : before === after ? "unchanged" : ctx.force ? "update" : "exists";
  planner.files.push({ path, before, after, outcome });
}

/** A file `init` merges into (hooks JSON, AGENTS.md). Returns the merge result for notes. */
export function planMerge(
  planner: Planner,
  ctx: { fs: FsPort; root: string },
  path: string,
  merge: (existing: string | null) => MergeResult,
): MergeResult | null {
  const found = inspect(ctx.fs, ctx.root, path);
  if (found.kind === "unsafe") {
    planner.refusals.push(`${path}: ${found.reason}`);
    return null;
  }
  const before = found.kind === "file" ? found.text : null;
  const result = merge(before);
  if (result.kind === "refuse") {
    planner.refusals.push(`${path}: ${result.reason}`);
  } else if (result.kind === "unchanged" || (before !== null && result.text === before)) {
    planner.files.push({ path, before, after: before ?? "", outcome: "unchanged" });
  } else {
    planner.files.push({
      path,
      before,
      after: result.text,
      outcome: before === null ? "create" : "update",
    });
  }
  return result;
}

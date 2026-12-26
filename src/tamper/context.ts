/**
 * What every rule sees: the change, the files, the matched entities, the changed source set `S`
 * and the exclusions. Built once per run by engine.ts.
 */

import type { Entity, Matching } from "./entities.ts";
import type { Files } from "./files.ts";
import { FIXES } from "./fixes.ts";
import { globMatcher } from "./glob.ts";
import type { ChangedFile, RawFinding, TamperInput } from "./types.ts";

const FIXTURE_DIRS = globMatcher(["**/fixtures/**", "**/__fixtures__/**"]);

export interface RuleContext {
  readonly files: Files;
  readonly input: TamperInput;
  readonly matching: Matching;
  readonly byPath: ReadonlyMap<string, ChangedFile>;
  /** `S`: changed, in-scope source files (03 §3.1). */
  readonly sources: ReadonlyMap<string, ChangedFile>;
  /** `tamper.excludePaths` (every rule). */
  readonly excluded: (path: string) => boolean;
  /** Test rules also skip fixture trees (03 §3.3 T01). */
  readonly testExcluded: (path: string) => boolean;
}

export function makeContext(files: Files, matching: Matching): RuleContext {
  const input = files.input;
  const exclude = globMatcher(
    (input.policy.get("tamper.excludePaths") as readonly string[] | undefined) ?? [],
  );
  return {
    files,
    input,
    matching,
    byPath: new Map(input.changes.map((c) => [c.path, c])),
    sources: new Map(input.changes.filter((c) => c.role === "source").map((c) => [c.path, c])),
    excluded: exclude,
    testExcluded: (path) => exclude(path) || FIXTURE_DIRS(path),
  };
}

/** True when `line` is an added head line of the changed file at `path` (new files: every line). */
export function isAdded(ctx: RuleContext, path: string, line: number): boolean {
  const change = ctx.byPath.get(path);
  if (change === undefined) {
    return false;
  }
  if (change.status === "added" || change.untracked) {
    return true;
  }
  return ctx.files.diff(change).added.has(line);
}

/** The head line a removed base line of `change` is anchored at. */
export function anchorOf(ctx: RuleContext, change: ChangedFile, baseLine: number): number {
  return change.status === "deleted" ? 0 : ctx.files.diff(change).anchor(baseLine);
}

/** Names of functions in a changed source file whose span overlaps a changed line. */
export function changedFunctions(ctx: RuleContext, path: string): Set<string> {
  const change = ctx.sources.get(path);
  if (change === undefined) {
    return new Set();
  }
  const facts = ctx.files.factsOrEmpty("head", path);
  const added = ctx.files.diff(change).added;
  return new Set(
    facts.definitions
      .filter((d) => d.kind !== "value" && [...added].some((l) => l >= d.line && l <= d.endLine))
      .map((d) => d.name),
  );
}

export function finding(
  rule: string,
  severity: "error" | "warn",
  at: { readonly file: string; readonly line: number; readonly baseLine?: number | null },
  message: string,
  evidence: string,
): RawFinding {
  return {
    rule,
    severity,
    file: at.file,
    line: at.line,
    baseLine: at.baseLine ?? null,
    message,
    evidence,
    fix: FIXES[rule] ?? FIXES[rule.split(".")[0] ?? ""] ?? "",
  };
}

/** A head entity's line counts as added when its declaration line is. */
export function entityAdded(ctx: RuleContext, entity: Entity): boolean {
  return isAdded(ctx, entity.file, entity.fact.line);
}

/**
 * Inputs of the tamper engine (02 §2.10). The engine is a pure function of these: every byte it
 * reads comes through {@link TamperSource}, and Python facts through {@link PythonFactsPort}, so
 * unit tests run on in-memory trees and the pipeline supplies git and the helper.
 */
import type { ConfigValue } from "../config/schema.ts";
import type { FactsResult } from "../core/test-facts.ts";
import type { Context, DiffStatus, Role, ScopeFinding, SkipReason } from "../core/types.ts";

/** One changed path with its scope role (`skipped` and `deleted` files are tamper input too). */
export interface ChangedFile {
  /** Head path; for a deletion, the deleted base path. */
  readonly path: string;
  /** Base path of a rename. */
  readonly oldPath: string | null;
  readonly status: DiffStatus;
  readonly role: Role | "skipped" | "deleted";
  readonly skipReason: SkipReason | null;
  readonly untracked: boolean;
}

export interface TamperSource {
  /** Base-ref bytes of a path, or null when it does not exist there. */
  readBase(path: string): Buffer | null;
  /** Head bytes (the working tree for a working-tree range), or null. */
  readHead(path: string): Buffer | null;
  /** Every file at head: tracked, plus untracked-not-ignored in a working-tree range. */
  listHead(): readonly string[];
  /** Every file at the base ref. */
  listBase(): readonly string[];
  /** Untracked files that ignore rules hide (working-tree ranges only; M18, N-PM-33). */
  ignoredUntracked(): readonly string[];
}

export interface PythonFactsPort {
  facts(
    files: ReadonlyArray<{ readonly key: string; readonly name: string; readonly bytes: Buffer }>,
  ): ReadonlyMap<string, FactsResult>;
}

export interface TamperInput {
  readonly changes: readonly ChangedFile[];
  readonly source: TamperSource;
  /** Effective policy: the base ref's in hook and Action mode (SEC-61). */
  readonly policy: ReadonlyMap<string, ConfigValue>;
  readonly context: Context;
  /** T08 findings raised while scoping (R-WD1, R-WD6, R-WD7, P2-W3, P4-W3), merged once. */
  readonly scopeFindings: readonly ScopeFinding[];
  /** Files scope made cannot-measure: their findings are about bytes, `line: 0` (OQ-24). */
  readonly unmeasurable: readonly { readonly path: string; readonly code: string }[];
  /** `null` when no changed or relevant file is Python. */
  readonly python: PythonFactsPort | null;
}

/** A finding before severity overrides: `rule` may be a sub-rule (`T08.mask`). */
export interface RawFinding {
  readonly rule: string;
  readonly severity: "error" | "warn";
  readonly file: string;
  readonly line: number;
  readonly baseLine: number | null;
  readonly message: string;
  readonly evidence: string;
  readonly fix: string;
  readonly span?: "file";
}

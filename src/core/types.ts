/**
 * Shared data types for the front half of the pipeline (range → diff → classify). Field names
 * follow report schema v1 (02 §3.1) where they surface in the report.
 */

export type Context = "cli" | "hook" | "action";
export type RangeKind = "worktree" | "merge-base" | "two-dot";

/** `run.range` in the report. */
export interface RangeInfo {
  readonly input: string | null;
  readonly kind: RangeKind;
  /** 40-hex commit. */
  readonly base: string;
  /** 40-hex commit, or `"WORKTREE"` for the working tree. */
  readonly head: string;
  readonly defaultBranch: string | null;
}

export const WORKTREE = "WORKTREE";

export type DiffStatus = "added" | "modified" | "renamed" | "deleted" | "type-changed";

/** One changed path as git reports it, before classification. */
export interface DiffFile {
  readonly path: string;
  /** Set for renames. */
  readonly oldPath: string | null;
  readonly status: DiffStatus;
  /** Git file mode on the head side (`100644`, `100755`, `120000`, `160000`), or null if unknown. */
  readonly mode: string | null;
  readonly binary: boolean;
  /** Changed lines on the head side, ascending, 1-based. */
  readonly changedLines: readonly number[];
  /** Untracked, non-ignored file in a working-tree range: every line counts as changed. */
  readonly untracked: boolean;
  /** Set when the path failed SEC-20 validation; such files are never opened. */
  readonly invalidPath: boolean;
}

export type Role = "source" | "test" | "config";
export type Language = "ts" | "js" | "py";

export type SkipReason =
  | "binary"
  | "symlink"
  | "submodule"
  | "invalid-path"
  | "cap"
  | "dependency-dir"
  | "build-output"
  | "declaration"
  | "config"
  | "migration"
  | "generated"
  | "vendored"
  | "minified"
  | "too-large"
  | "excluded"
  | "not-included"
  | "unsupported-language"
  | "encoding"
  | "parse-error";

/** `files[]` entry (02 §3.1), plus the line set the mutation phase needs. */
export interface ScopedFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly role: Role;
  readonly language: Language | null;
  /** Number of changed lines (the report field). */
  readonly changedLines: number;
  /** The changed line numbers themselves, ascending. */
  readonly lines: readonly number[];
  /** True when the file may be mutated (role `source`). */
  readonly mutable: boolean;
}

/** `skipped[]` entry (02 §3.1). */
export interface SkippedFile {
  readonly path: string;
  readonly reason: SkipReason;
}

/** A changed file the tamper rules could not read, with the side and the reader's own words. */
export interface TamperSkippedFile extends SkippedFile {
  /** Absent in older callers: read as `head`. */
  readonly side?: "head" | "base";
  readonly detail?: string;
}

/** A policy finding raised during scoping; the tamper engine (Phase 5) merges these. */
/**
 * R-WD8 (WF-W208): base source moved from `from` to `to`; or, with `package`, a committed
 * dependency (`to`, its directory) that source `from` imports and the head manifest declares; or,
 * with `excluded`, a changed file `to` the base config excludes that source `from` imports.
 */
export interface SourceMoveNotice {
  readonly from: string;
  readonly to: string;
  readonly package?: string;
  /** Source `from` imports `to`, a changed file the base config excludes: left unmeasured. */
  readonly excluded?: true;
  /** WF-W211 (PE-10a): `from` lost measured lines and `to`, an excluded file, gained code. */
  readonly code?: "WF-W211";
  /** For WF-W211: why `to` is not measured. */
  readonly reason?: string;
}

export interface ScopeFinding {
  readonly rule: "T08";
  readonly severity: "error" | "warn";
  /** The file that carries the change (`.gitattributes`, or the source file itself). */
  readonly file: string;
  /** The changed source file affected. */
  readonly path: string;
  /**
   * Head line in `file` the finding points at. Byte and size routes, and other findings about a
   * whole file, carry `line: 0` and `span: "file"` (OQ-24).
   */
  readonly line: number;
  readonly span: "line" | "file";
  readonly message: string;
  /** `unmeasurable`: reported as `T08.unmeasurable` (R-WD8: moved source that cannot be measured). */
  readonly subRule?: "unmeasurable";
}

export interface ScopeResult {
  readonly files: readonly ScopedFile[];
  readonly skipped: readonly SkippedFile[];
  /** Deleted paths: tamper input only, never in `files` (02 §2.2.3 rule 1). */
  readonly deleted: readonly string[];
  readonly findings: readonly ScopeFinding[];
  /** Set when more changed source files exist than the cap allows: the run cannot measure. */
  readonly capExceeded: { readonly sourceFiles: number; readonly limit: number } | null;
  /** R-WD8 backstop input, from the raw diff apart from classification (`sourceOrigin`). */
  readonly origin?: {
    readonly lines: ReadonlyArray<{ readonly path: string; readonly lines: readonly number[] }>;
    readonly strays: ReadonlyArray<{
      readonly name: string;
      readonly from: string;
      readonly at: string;
    }>;
    readonly imports?: ReadonlyArray<{ readonly path: string; readonly from: string }>;
  };
  /** R-WD8: base source this change moved to a test, helper or excluded path (WF-W208). */
  readonly moves?: ReadonlyArray<SourceMoveNotice>;
  /** R-WD6: source at base that the change made unreadable (WF-E319) or too large (WF-E320). */
  readonly unmeasurable: ReadonlyArray<{
    readonly path: string;
    readonly code: "WF-E319" | "WF-E320";
  }>;
}

/**
 * `tamper[]` entry (02 §3.1). `rule` is a rule (`T01`) or a sub-rule (`T08.mask`, `T01.todo`).
 * For a removal, `line` is the head anchor and `baseLine` the removed base line; a finding about
 * a whole file's bytes has `line: 0` and `span: "file"` (OQ-24).
 */
export interface TamperFinding {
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

/** What the tamper engine hands the verdict and the reporters (02 §2.10, §2.11). */
export interface TamperResult {
  /** Sorted by (file, line, rule); severity overrides from policy already applied. */
  readonly findings: readonly TamperFinding[];
  /** `fail` on any error, `warn` on any warning, else `pass` (PRD FR-43). */
  readonly verdict: "pass" | "warn" | "fail";
  /** Changed files the rules could not read (parse error, encoding): listed, never silent. */
  readonly skipped: readonly TamperSkippedFile[];
  /** Changed policy, CI and execution-hook files: the SEC-62 banner list. */
  readonly policyFiles: readonly string[];
  /** Runner and interpreter inputs the change altered: R-PM4 turns an error they cause into
   * class `repo` with a `T08.unmeasurable` finding (see `tamper/unmeasurable.ts`). */
  readonly runnerInputs: readonly RunnerInputChange[];
  /** Test cases the change added or modified, sorted by (file, id) (`run.changedTests`). */
  readonly changedTests: readonly ChangedTest[];
}

/** A test case the change added or modified (no-bail spec §5). */
export interface ChangedTest {
  /** The runners' test ID: `<file>::<suite > test>` (JS) or the pytest node ID. */
  readonly id: string;
  readonly file: string;
  readonly change: "added" | "modified";
  /** Anchored regex matching every runtime ID of the test (parametrised rows included). */
  readonly pattern: string;
}

/** One change to what decides the test runner or interpreter (R-PM4). */
export interface RunnerInputChange {
  readonly file: string;
  readonly line: number;
  /** `devDependencies.vitest`, `engines.node`, `.nvmrc`, `requires-python`, ... */
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
}

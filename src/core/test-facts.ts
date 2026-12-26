/**
 * Static facts about one version of one file, for the tamper engine (02 §2.10, 03 §3.1). The JS/TS
 * front end (`lang/js/facts.ts`, Babel) and the Python helper (`facts` command, stdlib `ast` and
 * `tokenize`) both produce this shape, so every rule is written once. Facts are plain data: no
 * AST node survives the front end, and nothing here is ever executed.
 *
 * Texts are normalised (whitespace collapsed, comments dropped) so that a reformat gives the same
 * facts (FR-120), and capped at {@link FACT_TEXT_CAP} characters.
 */

export const FACT_TEXT_CAP = 200;

/** Assertion strength, 03 §3.1 table: 4 exact, 3 partial, 2 relational or type, 1 existence. */
export type AssertLevel = 0 | 1 | 2 | 3 | 4;

/** T05 patterns: (a) literal against literal, (b) one expression on both sides, (c) self-derived. */
export type Tautology = "literal" | "same" | "self-derived";

export interface AssertionFact {
  readonly line: number;
  readonly level: AssertLevel;
  /** `toBe`, `not.toBe`, `assert==`, `assertEqual`, `raises`, ... */
  readonly matcher: string;
  /** Normalised subject (`expect(<subject>)`, the left side of a compare), or null. */
  readonly subject: string | null;
  /** Normalised expected value, or null. */
  readonly expected: string | null;
  readonly snapshot: boolean;
  readonly tautology: Tautology | null;
  /** Callee names called inside the subject (`quota.remaining_quota(1)` gives `remaining_quota`). */
  readonly calls: readonly string[];
  /** `approx` tolerance, when one was given as a literal (T03, Python). */
  readonly tolerance: number | null;
  /** The whole assertion, normalised: the move-tolerant identity of a T05 finding. */
  readonly text: string;
}

export type MarkerKind =
  | "skip"
  | "only"
  | "todo"
  | "xfail"
  | "fails"
  | "skipIf"
  | "runIf"
  | "importorskip"
  | "collect-ignore";

/** What a `skipIf` / `runIf` / `skipif` condition reads (T01.conditional, OQ-15). */
export type MarkerCondition = "platform" | "ci" | "other";

export interface MarkerFact {
  readonly line: number;
  readonly kind: MarkerKind;
  readonly condition: MarkerCondition | null;
  readonly text: string;
}

export interface MockFact {
  readonly line: number;
  /** `module`: `vi.mock(p)` / `jest.mock(p)`; `symbol`: `patch("pkg.m.k")`; `spy`: `vi.spyOn`. */
  readonly kind: "module" | "symbol" | "spy";
  /** Module specifier as written (`../src/quota`), dotted target (`pkg.quota.f`), or spied object. */
  readonly target: string;
  /** Full replacement (automock, or a factory that does not spread the original). */
  readonly full: boolean;
  /** Keys a partial factory or a spy replaces. */
  readonly keys: readonly string[];
  /** A spy with no mock implementation: the real code still runs. */
  readonly passThrough: boolean;
  readonly text: string;
}

export interface InlineSnapshotFact {
  readonly line: number;
  readonly value: string;
}

export interface TestFact {
  /** Identity inside the file: describe chain and title (`a > b`), or `Class::test_name`. */
  readonly id: string;
  readonly kind: "test" | "suite";
  readonly title: string;
  readonly line: number;
  readonly endLine: number;
  /** Rows of an `.each` / `parametrize` table, or null for a plain test. */
  readonly rows: number | null;
  /** Normalised body tokens, title excluded (rename and move matching, 03 §3.1). */
  readonly tokens: readonly string[];
  /** As `tokens`, with literals and table parameters replaced by `_` (consolidation matching). */
  readonly shape: readonly string[];
  readonly assertions: readonly AssertionFact[];
  /** Plain callee names the body calls (helper inlining, T07 subjects). */
  readonly calls: readonly string[];
  readonly markers: readonly MarkerFact[];
  readonly mocks: readonly MockFact[];
  readonly inlineSnapshots: readonly InlineSnapshotFact[];
  /** JS: a title in the chain is built at runtime (template with `${}`, a variable, a call). */
  readonly dynamicTitle?: boolean;
  /** JS: a title in the chain belongs to an `.each` table, so runners format its placeholders. */
  readonly tableTitle?: boolean;
}

/** A same-file function (or one in a helper module) that asserts or reads files. */
export interface HelperFact {
  readonly name: string;
  readonly line: number;
  readonly assertions: readonly AssertionFact[];
  /** Index of the parameter that reaches a file read (a T11 reader helper), or null. */
  readonly readsParam: number | null;
}

export interface CommentFact {
  readonly line: number;
  /** Comment body without delimiters, whitespace collapsed. */
  readonly text: string;
}

export interface ImportFact {
  readonly line: number;
  /** Module specifier (`../src/a`, `pkg.quota`, `pkg` for `from pkg import quota`). */
  readonly source: string;
  /** Imported → local names. `*` for namespace imports. */
  readonly names: ReadonlyArray<{ readonly imported: string; readonly local: string }>;
}

/** Where a path literal is relative to: the file's directory or the process cwd. */
export type PathBase = "file" | "cwd";

export type ReadKind =
  | "file-read"
  | "raw-import"
  | "stringify"
  | "source-inspect"
  | "code-object"
  | "disassemble"
  | "shell-read"
  | "helper-call";

/** T11 inputs: a read of source text, or a stringified function. */
export interface ReadFact {
  readonly line: number;
  readonly kind: ReadKind;
  /** The path literal read, when the front end could fold it to one. */
  readonly path: string | null;
  readonly pathBase: PathBase;
  /** The identifier stringified or inspected, or the helper called (`helper-call`). */
  readonly target: string | null;
  /** For `helper-call`: the argument index that carries `path`. */
  readonly argIndex: number | null;
  readonly text: string;
}

export type ProbeKind = "env" | "location" | "argv" | "tmpdir";

/** T12 inputs: code that could tell a mutation run from a real one. */
export interface ProbeFact {
  readonly line: number;
  readonly kind: ProbeKind;
  /** Env var name, or the literal compared against. */
  readonly name: string;
  /** Used as a condition (if, ternary, `!`, `&&`, `||`, compared with a literal). */
  readonly truthy: boolean;
  readonly text: string;
}

export interface DefinitionFact {
  readonly name: string;
  readonly kind: "function" | "class" | "value" | "method";
  readonly line: number;
  readonly endLine: number;
}

export interface FileFacts {
  readonly tests: readonly TestFact[];
  readonly helpers: readonly HelperFact[];
  readonly comments: readonly CommentFact[];
  readonly imports: readonly ImportFact[];
  readonly reads: readonly ReadFact[];
  readonly probes: readonly ProbeFact[];
  readonly definitions: readonly DefinitionFact[];
  /** Markers that apply to a whole file: `pytestmark`, `collect_ignore`. */
  readonly fileMarkers: readonly MarkerFact[];
  /** Mocks outside any test (hoisted `vi.mock`, module-level `patch`). */
  readonly fileMocks: readonly MockFact[];
  /** Python: names a module binds by import (collaborators for T07). */
  readonly importedNames: readonly string[];
  /** Python: pytest hooks a conftest defines (`pytest_runtest_logreport`, ...). */
  readonly hooks: readonly string[];
}

/** Why a file has no facts. */
export type FactsSkip = "parse-error" | "encoding" | "too-large" | "unavailable";

export type FactsResult =
  | { readonly kind: "ok"; readonly facts: FileFacts }
  | { readonly kind: "skipped"; readonly reason: FactsSkip; readonly detail: string };

export const EMPTY_FACTS: FileFacts = Object.freeze({
  tests: [],
  helpers: [],
  comments: [],
  imports: [],
  reads: [],
  probes: [],
  definitions: [],
  fileMarkers: [],
  fileMocks: [],
  importedNames: [],
  hooks: [],
});

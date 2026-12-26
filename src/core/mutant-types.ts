/**
 * Mutation data model shared by the language front ends (lang/js, lang/py) and the
 * language-neutral planner (mutate/). Field names follow report schema v1 `mutants[]`
 * (02 §3.1) where they surface in the report.
 *
 * Boundary note (02 §5.2): `mutate` may not import `lang/*` and the reverse, so the hand-off
 * between them is these plain types. A front end turns one source file into a `FileCandidates`;
 * the planner suppresses, dedupes, caps, samples, fingerprints and numbers them.
 */

/**
 * Operator classes in priority order (FR-12 as amended by PLAN §3.6.3): boundary > equality >
 * negate > logical > return > arithmetic > constant > boolean > delete. The order is also the
 * "operator-catalogue order" R-QA26 uses to pick the kept mutant among duplicates.
 */
export const OPERATOR_PRIORITY = [
  "boundary",
  "equality",
  "negate",
  "logical",
  "return",
  "arithmetic",
  "constant",
  "boolean",
  "delete",
] as const;

export type Operator = (typeof OPERATOR_PRIORITY)[number];

/** 0 is the highest priority. */
export function priorityOf(operator: Operator): number {
  return OPERATOR_PRIORITY.indexOf(operator);
}

/** One-line description per class, for `docs/operators.md` (Q12). */
export const OPERATOR_DOCS: Readonly<Record<Operator, string>> = {
  boundary: "`<`→`<=`, `<=`→`<`, `>`→`>=`, `>=`→`>`",
  equality: "`===`↔`!==`, `==`↔`!=`",
  negate:
    "an `if` or ternary test `c` → `!(c)`; an `if` test → `false`, only when every other mutant on the line was caught",
  logical: "`&&`↔`||`, `??`→`&&`; logical assignment is never mutated",
  return:
    'the returned value is replaced by kind: `0`, `1`, `""`, `"wouldfail"`, `[]`, `null`, `undefined` (`undefined!` in TypeScript)',
  arithmetic:
    "`+`↔`-`, `*`↔`/`, `%`→`*`, `+=`↔`-=`, `*=`↔`/=`; never string concatenation, `**`, `++`, `--` or other unary operators",
  constant:
    "an integer literal `n` → `n + 1` inside a function body, in a comparison, an arithmetic operand, a call argument, a `return` argument or the initialiser of a local",
  boolean: "`true`↔`false`",
  delete: "a call statement or a `throw` statement is removed (shown as `(statement removed)`)",
};

/** Why a candidate is excluded from the score before any test runs. */
export type EquivalenceReason = "pattern:clamp" | "config" | "duplicate";

/**
 * One possible mutant, as a language front end found it. Offsets are into the decoded source
 * text (UTF-16 code units, BOM excluded); the planner turns them into byte offsets.
 */
export interface Candidate {
  readonly operator: Operator;
  /** Mutated span: start (inclusive) and end (exclusive) offsets into the text. */
  readonly start: number;
  readonly end: number;
  /** Text that replaces the span. */
  readonly replacement: string;
  /** Enclosing scope path: `Class.method`, `outer.inner`, `<anonymous>`, `<module>`. */
  readonly function: string;
  /** Source text of the anchor node (normalised for the fingerprint by the planner). */
  readonly anchorText: string;
  /** Lines (1-based) spanned by the anchor node. */
  readonly anchor: { readonly line: number; readonly endLine: number };
  /** Set when the front end recognised a likely-equivalent shape (PLAN §3.6.3 clamp rule). */
  readonly equivalent: "pattern:clamp" | null;
  /**
   * The exact edit in the stored file's own bytes (BOM included), for front ends whose source
   * is not UTF-8 (a PEP 263 cookie, N-W40-4). Absent: the planner encodes the text edit as UTF-8.
   */
  readonly bytes?: {
    readonly start: number;
    readonly end: number;
    readonly replacement: Buffer;
  };
}

/**
 * PE-14: an `if` condition replaced by `false`. It ranks below every operator class and never
 * joins a first wave that has anything else: it runs as a PR-3A-12 escalation, when every mutant
 * that ran on its line was caught, or when the line has no other candidate (`if (!ready) {`). A
 * change with no other candidate anywhere runs them as its first wave (PE-27a).
 */
export function isLastResort(m: {
  readonly operator: Operator;
  readonly replacement: string;
}): boolean {
  return m.operator === "negate" && (m.replacement === "false" || m.replacement === "False");
}

/** An inline suppression comment (FR-82, R20) resolved to the line it covers. */
export interface Directive {
  /** Line of the comment itself. */
  readonly line: number;
  /** The line whose mutants it suppresses (the next code line, or its own line). */
  readonly target: number;
  readonly kind: "next-line" | "same-line";
  /** Reason text; `null` means reasonless, which never suppresses (R20). */
  readonly reason: string | null;
}

/** Skip-list contexts (FR-11, 02 §2.4.1 as amended by P2-W1). */
export type ContextSkip = "logging" | "assertion" | "import" | "type-only" | "literal-constant";

/**
 * A changed code line that got no candidate, and why (P2-W1, P2-W4): a skip-list context, or no
 * operator applies to it. Blank and comment-only lines are not listed.
 */
export interface UncoveredLine {
  readonly line: number;
  readonly reason: ContextSkip | "no-mutable-code";
}

/** What a language front end returns for one source file. */
export type FileCandidates =
  | {
      readonly kind: "ok";
      readonly candidates: readonly Candidate[];
      readonly directives: readonly Directive[];
      /** Changed code lines without a candidate (optional until every front end reports it). */
      readonly uncovered?: readonly UncoveredLine[];
      /**
       * Whether a changed line holds code that runs (PE-28): not only comments, types, imports or
       * brackets. Absent means yes, so a front end that cannot tell never hides unmeasured code.
       */
      readonly executable?: boolean;
      /** Validates a mutated text with the same parser settings that parsed the original. */
      readonly validate?: (mutated: string) => Validity;
    }
  | { readonly kind: "parse-error"; readonly message: string };

export interface GenerateOptions {
  /** Operator classes switched on (`operators.<class>`). */
  readonly operators: ReadonlySet<Operator>;
  /** Config `skipCalls`, added to the built-in logging patterns. */
  readonly skipCalls: readonly string[];
}

/**
 * A validity verdict: valid, a syntax error, or (Python, 02 §2.8 row 2) a mutant that compiles to
 * the original bytecode and is reported `equivalent`.
 */
export type Validity = boolean | "bytecode-identical";

/**
 * A language front end, as the planner sees it. `generate` gets the decoded text (no BOM) and
 * the changed lines; `validate` says whether a mutated text is still valid source.
 */
export interface LanguageGenerator {
  generate(
    path: string,
    text: string,
    changed: readonly number[],
    options: GenerateOptions,
    bytes?: Buffer,
  ): FileCandidates;
  validate(path: string, mutated: string): Validity;
  /** Decodes stored bytes when the language declares its own encoding; default UTF-8 + BOM. */
  decode?(bytes: Buffer): { readonly text: string; readonly bomBytes: number };
}

/** Report v1 mutant status (02 §3.1). */
export type MutantStatus =
  | "killed"
  | "timeout"
  | "survived"
  | "uncovered"
  | "invalid"
  | "ignored"
  | "equivalent"
  | "not-run";

/**
 * P4-D15: the `not-run` reason of a suspicious kill whose serial confirmation the deadline kept
 * from running. Its true status is unknown; the report decides the outcome both ways.
 */
export const UNCONFIRMED_KILL = "unconfirmed-kill";

/** A dropped Python escalation break whose wave had no line that could take a canary (P4-D15). */
export const NO_CANARY_SITE = "no-canary-site";

/**
 * PE-62: how `statusReason` starts for a break the report lists as `survived` although its run
 * gave no result. Public (PE-64): whoever counts real survivors leaves these out.
 */
export const COUNTED_AS_MISSED = "counted-as-missed: ";
export const isCountedAsMissed = (m: {
  readonly status: string;
  readonly statusReason: string | null;
}): boolean => m.status === "survived" && m.statusReason?.startsWith(COUNTED_AS_MISSED) === true;

/**
 * A reported mutant (report v1 `mutants[]`, generation fields only; execution fields are added
 * in Phase 3). Positions are 1-based; columns count UTF-16 code units from after a BOM.
 */
export interface MutantRecord {
  readonly id: string;
  readonly fingerprint: string;
  readonly file: string;
  readonly function: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly anchor: { readonly line: number; readonly endLine: number };
  readonly operator: Operator;
  readonly original: string;
  readonly replacement: string;
  readonly lineText: { readonly original: string; readonly mutated: string };
  readonly status: MutantStatus;
  readonly statusReason: string | null;
  /** R-QA26: the id of the kept mutant whose mutated source is identical; otherwise null. */
  readonly duplicateOf: string | null;
  /** The exact edit, for the sandbox writer: byte offsets in the stored file (BOM included). */
  readonly patch: MutantPatch;
}

export interface MutantPatch {
  readonly start: number;
  readonly end: number;
  /** The full replacement text (`replacement` above is clipped for display). */
  readonly text: string;
  /** The replacement in the file's own encoding, when it is not UTF-8 (`Candidate.bytes`). */
  readonly bytes?: Buffer;
}

/** The mutated file: the original bytes with only `[start, end)` replaced (02 A3). */
export function applyPatch(bytes: Buffer, patch: MutantPatch): Buffer {
  return Buffer.concat([
    bytes.subarray(0, patch.start),
    patch.bytes ?? Buffer.from(patch.text, "utf8"),
    bytes.subarray(patch.end),
  ]);
}

/** R-QA23: `run.linesSampled`. */
export interface LinesSampled {
  readonly mutated: number;
  readonly total: number;
}

/** The generation result for a whole change: what `--dry-run` lists and Phase 3 executes. */
export interface MutantPlan {
  readonly seed: number;
  readonly caps: { readonly maxMutants: number; readonly maxMutantsPerLine: number };
  /** Valid, non-ignored, non-equivalent candidates before sampling (02 §2.4.3). */
  readonly candidates: number;
  readonly sampled: boolean;
  readonly linesSampled: LinesSampled;
  /** Changed source files with a candidate (`total`) and with a selected mutant (`sampled`). */
  readonly filesSampled: { readonly sampled: number; readonly total: number };
  /** Changed source files that had candidates but got no mutant under the cap (OQ-03). */
  readonly notSampled: readonly string[];
  /** Per file, candidate lines that got no mutant under the cap (Phase 2 review M5). */
  readonly unsampledLines: ReadonlyMap<string, readonly number[]>;
  readonly staleEquivalents: readonly string[];
  /** Per in-scope source file: mutants reported for it. */
  readonly perFile: ReadonlyMap<string, number>;
  /** Selected, ignored, equivalent and invalid mutants, sorted and numbered (02 §2.4.4). */
  readonly mutants: readonly MutantRecord[];
  /** Ids of the selected (to-run) mutants in dispatch order (02 §2.4.3 step 6). */
  readonly dispatch: readonly string[];
  /**
   * PR-3A-12: escalation candidates, one per line that got a mutant, in priority order, numbered
   * after `mutants`. Reported only when one runs (`escalated: true`).
   */
  readonly reserve?: readonly MutantRecord[];
}

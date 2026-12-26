/**
 * The JSON protocol of python/wouldfail_helper.py (02 ADR-04), checked field by field.
 *
 * The helper runs under the user's interpreter, so its answer is input like any other: a missing
 * or mistyped field is a `WF-E401` (never a guess), and nothing it returns is trusted beyond the
 * shape checked here. Every position is a byte offset into the file as it is on disk.
 */
import {
  arr,
  bad,
  bool,
  int,
  type Json,
  obj,
  oneOf,
  parseEnvelope,
  str,
  strs,
} from "./json-shape.ts";

export const HELPER_PROTOCOL = 3;

/** The nine operator classes, in priority order (02 §2.4.1 as amended by PLAN §3.6.3). */
export const PY_OPERATORS = [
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
export type PyOperator = (typeof PY_OPERATORS)[number];

/**
 * Why the helper could not analyse a whole file (P4-W1). `parse-error` and `encoding` mean the
 * interpreter itself rejects the file; the others are limits. Every one is cannot-measure
 * (WF-E322) for changed source, never a verdict-neutral skip (see analysis.ts).
 */
export type PyFileSkip =
  | "encoding"
  | "parse-error"
  | "too-large"
  | "binary"
  | "too-complex"
  | "unsupported-encoding";
export type PyPreStatus =
  | { readonly status: "invalid"; readonly reason: "syntax" }
  | { readonly status: "equivalent"; readonly reason: "bytecode-identical" | "pattern:clamp" };

export interface LineRange {
  readonly line: number;
  readonly endLine: number;
}

/** One candidate from the `mutants` command. Lines and columns are 1-based. */
export interface PyMutant {
  readonly operator: PyOperator;
  /** Byte span replaced, `[start, end)`. */
  readonly start: number;
  readonly end: number;
  /** Display text of the span and its replacement (decoded from the file's codec). */
  readonly original: string;
  readonly replacement: string;
  /** Exact bytes in the file's codec: what is spliced, never re-encoded text (P4-W1). */
  readonly originalBytes: Buffer;
  readonly replacementBytes: Buffer;
  readonly line: number;
  /** Code-point column, 1-based; `endColumn` is exclusive. */
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly anchor: LineRange;
  /** Probe site: a hit on any of these lines means the anchor's statement began executing. */
  readonly site: LineRange;
  /** `Class.method`, `outer.inner`, `<anonymous>` or `<module>` (02 §2.4.4). */
  readonly function: string;
  readonly anchorText: string;
  /** Decided before any run (02 §2.8 rows 1-2, PLAN §3.6.3 clamp rule), or null. */
  readonly pre: PyPreStatus | null;
  /** R-QA26: index (in this response) of the kept mutant with identical mutated bytes. */
  readonly duplicateOf: number | null;
}

export type PyMutantsResult =
  | { readonly skipped: PyFileSkip; readonly detail: string }
  | {
      readonly skipped: null;
      readonly encoding: string;
      readonly bom: boolean;
      /** Candidates dropped because their span could not be verified. */
      readonly dropped: number;
      /** A changed line holds code that runs (PE-28). */
      readonly executable: boolean;
      readonly mutants: readonly PyMutant[];
    };

export interface PyImportsResult {
  /** Source file (relative to the package root) → candidate test files, sorted. */
  readonly candidates: ReadonlyMap<string, readonly string[]>;
  /** Files whose imports could not be read; tests reaching them select every target. */
  readonly unparsed: readonly string[];
}

export type PyValidateResult = PyPreStatus | null;

// ---- shape checks -----------------------------------------------------------------------

function range(value: unknown, what: string): LineRange {
  const o = obj(value, what);
  const line = int(o, "line", 1);
  const endLine = int(o, "endLine", line);
  return { line, endLine };
}

export const SKIPS: readonly PyFileSkip[] = [
  "encoding",
  "parse-error",
  "too-large",
  "binary",
  "too-complex",
  "unsupported-encoding",
];

function b64(o: Json, key: string): Buffer {
  const text = str(o, key);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    bad(`${key} is not base64`);
  }
  return Buffer.from(text, "base64");
}

function pre(o: Json): PyPreStatus | null {
  const status = o["status"];
  const reason = o["statusReason"];
  if (status === null && reason === null) {
    return null;
  }
  if (status === "invalid" && reason === "syntax") {
    return { status, reason };
  }
  if (status === "equivalent" && (reason === "bytecode-identical" || reason === "pattern:clamp")) {
    return { status, reason };
  }
  return bad(`status ${String(status)}/${String(reason)}`);
}

/** Review m6: the clamp rule only ever marks a `boundary` mutant. */
function clampOnBoundary(status: PyPreStatus | null, o: Json, index: number): PyPreStatus | null {
  if (status?.reason === "pattern:clamp" && o["operator"] !== "boundary") {
    bad(`mutants[${index}] is pattern:clamp on ${String(o["operator"])}`);
  }
  return status;
}

function mutant(value: unknown, index: number, count: number, size: number): PyMutant {
  const o = obj(value, `mutants[${index}]`);
  const start = int(o, "start");
  const end = int(o, "end", start);
  if (end > size) {
    bad(`mutants[${index}] span ends past the file`);
  }
  const line = int(o, "line", 1);
  const endLine = int(o, "endLine", line);
  const dup = o["duplicateOf"];
  if (
    dup !== null &&
    (typeof dup !== "number" ||
      !Number.isSafeInteger(dup) ||
      dup < 0 ||
      dup >= count ||
      dup === index)
  ) {
    bad(`mutants[${index}].duplicateOf`);
  }
  return {
    operator: oneOf(o, "operator", PY_OPERATORS),
    start,
    end,
    original: str(o, "original"),
    replacement: str(o, "replacement"),
    originalBytes: b64(o, "originalBytes"),
    replacementBytes: b64(o, "replacementBytes"),
    line,
    column: int(o, "column", 1),
    endLine,
    endColumn: int(o, "endColumn", 1),
    anchor: range(o["anchor"], "anchor"),
    site: range(o["site"], "site"),
    function: str(o, "function"),
    anchorText: str(o, "anchorText"),
    pre: clampOnBoundary(pre(o), o, index),
    duplicateOf: dup as number | null,
  };
}

/** `mutants`; `size` is the byte length of the file the helper read. */
export function parseMutants(stdout: Buffer, size: number): PyMutantsResult {
  const o = parseEnvelope(stdout, "mutants");
  if (o["skipped"] !== null) {
    return { skipped: oneOf(o, "skipped", SKIPS), detail: str(o, "detail") };
  }
  const raw = arr(o, "mutants");
  return {
    skipped: null,
    encoding: str(o, "encoding"),
    bom: bool(o, "bom"),
    dropped: int(o, "dropped"),
    executable: bool(o, "executable"),
    mutants: raw.map((m, i) => mutant(m, i, raw.length, size)),
  };
}

export function parseValidate(stdout: Buffer, count: number): PyValidateResult[] | PyFileSkip {
  const o = parseEnvelope(stdout, "validate");
  if (o["skipped"] !== null) {
    return oneOf(o, "skipped", SKIPS);
  }
  const results = arr(o, "results").map((r, i) => pre(obj(r, `results[${i}]`)));
  return results.length === count ? results : bad("validate result count");
}

export function parseImports(stdout: Buffer, targets: readonly string[]): PyImportsResult {
  const o = parseEnvelope(stdout, "imports");
  const raw = obj(o["candidates"], "candidates");
  const candidates = new Map<string, readonly string[]>();
  for (const target of targets) {
    if (!Object.hasOwn(raw, target)) {
      bad(`candidates misses ${target}`);
    }
    candidates.set(target, strs(raw, target));
  }
  return { candidates, unparsed: strs(o, "unparsed") };
}

export interface HelperVersion {
  readonly protocol: number;
  readonly python: readonly [number, number, number];
  readonly commands: readonly string[];
}

export function parseVersion(stdout: Buffer): HelperVersion {
  const o = parseEnvelope(stdout, "version");
  const py = arr(o, "python");
  if (py.length !== 3 || !py.every((n) => typeof n === "number" && Number.isSafeInteger(n))) {
    bad("python version");
  }
  return {
    protocol: int(o, "protocol", 1),
    python: py as unknown as readonly [number, number, number],
    commands: strs(o, "commands"),
  };
}

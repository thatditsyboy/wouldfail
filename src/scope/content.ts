/**
 * Content rules of 02 §2.2.3 rule 6 (generated marker, binary, encoding, minified, too large),
 * decided per R-WD6 (PLAN §3.6.6) so the change under review cannot move its own source out of
 * scope by editing the file's content:
 *
 * - A file that exists at the base ref is judged by its BASE version. If it was source at base and
 *   the head version trips a content rule, a T08 error finding is raised and:
 *   - generated marker or minified: the file stays in scope (it is still parseable text);
 *   - binary or invalid encoding: it cannot be read as text, so the run is cannot-measure
 *     (WF-E319);
 *   - over 1 MiB: the run is cannot-measure (WF-E320).
 * - A file new in the change may be excluded by its head content, always visibly (`skipped`),
 *   and with a T08 warn finding when it sits under a directory that holds source at base.
 * - R-WD7: when the change also deletes (or renames away) a file that was source at base, a new
 *   file under a source root that a content rule would exclude is judged as base source, with no
 *   similarity test, so a `git mv` plus padding cannot sidestep the rule above.
 *
 * Python source is decoded by its PEP 263 coding cookie (P4-W5, `py-encoding.ts`).
 * Findings carry the line they point at; byte and size routes are file-wide (OQ-24).
 */
import type { Language, ScopeFinding, SkipReason } from "../core/types.ts";
import { isReadablePython, isUtf8 } from "./py-encoding.ts";

export const MAX_FILE_BYTES = 1024 * 1024;
const MARKER_LINES = 5;
const MAX_SCAN_CHARS = 10_000;

export type ContentReason = "generated" | "binary" | "encoding" | "too-large" | "minified";

const UTF16_32_BOMS = [
  Buffer.from([0xff, 0xfe]),
  Buffer.from([0xfe, 0xff]),
  Buffer.from([0x00, 0x00, 0xfe, 0xff]),
];

export function hasWideBom(bytes: Buffer): boolean {
  return UTF16_32_BOMS.some((bom) => bytes.subarray(0, bom.length).equals(bom));
}

function firstLines(bytes: Buffer, count: number): string[] {
  return bytes
    .subarray(0, 64 * 1024)
    .toString("latin1")
    .split("\n")
    .slice(0, count)
    .map((l) => l.slice(0, MAX_SCAN_CHARS));
}

const LONG_LINE = 1000;

/** Any line over 1,000 chars and an average line length over 200 (02 §2.2.3 rule 6). */
export function isMinified(bytes: Buffer): boolean {
  const lines = bytes.toString("latin1").split("\n");
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 0);
  return longest > LONG_LINE && bytes.length / lines.length > 200;
}

/** 1-based line of the generated marker (in the first 5 lines), or null. */
function markerLine(bytes: Buffer): number | null {
  const at = firstLines(bytes, MARKER_LINES).findIndex(
    (l) => l.includes("@generated") || l.includes("DO NOT EDIT"),
  );
  return at === -1 ? null : at + 1;
}

/** 1-based line of the first line over 1,000 characters, or 0. */
function longLine(bytes: Buffer): number {
  return (
    bytes
      .toString("latin1")
      .split("\n")
      .findIndex((l) => l.length > LONG_LINE) + 1
  );
}

/**
 * The first content rule one version of a file trips, or `null`. Unreadable and oversize come
 * first, so a marker or a minified line can never mask them (a `@generated` head with a NUL is
 * still unreadable). Python text is decoded by its coding cookie (P4-W5); everything else must be
 * UTF-8.
 */
export function contentReason(
  bytes: Buffer,
  language: Language | null = null,
): ContentReason | null {
  if (bytes.subarray(0, 8000).includes(0)) {
    // A UTF-16/32 file has NULs too; that is an encoding problem, not a binary file (N-W40-2).
    return hasWideBom(bytes) ? "encoding" : "binary";
  }
  if (bytes.length > MAX_FILE_BYTES) {
    return "too-large";
  }
  if (!(language === "py" ? isReadablePython(bytes) : isUtf8(bytes))) {
    return "encoding";
  }
  if (markerLine(bytes) !== null) {
    return "generated";
  }
  return isMinified(bytes) ? "minified" : null;
}

export type Unmeasurable = "WF-E319" | "WF-E320";

export interface ContentDecision {
  /** `null`: the file is source. */
  readonly reason: SkipReason | null;
  readonly finding: ScopeFinding | null;
  readonly unmeasurable: Unmeasurable | null;
}

const MADE_BY_CHANGE: Readonly<Record<ContentReason, string>> = {
  generated: "look generated (a @generated or DO NOT EDIT marker in its first 5 lines)",
  minified: "look minified (a line over 1,000 characters)",
  binary: "binary (a NUL byte)",
  encoding: "unreadable as text (not valid UTF-8, or not valid in its declared Python encoding)",
  "too-large": "larger than 1 MiB",
};

/** Where a content finding points (OQ-24): the marker or long line, else the whole file. */
function position(reason: ContentReason, head: Buffer): Pick<ScopeFinding, "line" | "span"> {
  const line =
    reason === "generated" ? markerLine(head) : reason === "minified" ? longLine(head) : 0;
  return line === null || line === 0 ? { line: 0, span: "file" } : { line, span: "line" };
}

function finding(
  path: string,
  severity: ScopeFinding["severity"],
  at: Pick<ScopeFinding, "line" | "span">,
  message: string,
): ScopeFinding {
  return { rule: "T08", severity, file: path, path, ...at, message };
}

export interface ContentContext {
  /** A new file sits under a directory that holds source at base. */
  readonly underSourceRoot: boolean;
  /**
   * R-WD7: a file that was source at base and that this change deletes or renames away, or null.
   * When set, a new file under a source root is judged as base source.
   */
  readonly replaces: string | null;
}

/** A base-source verdict on a head that trips `headReason` (R-WD6, and R-WD7 via `how`). */
function madeByChange(
  path: string,
  headReason: ContentReason,
  head: Buffer,
  how: string,
): ContentDecision {
  const error = finding(
    path,
    "error",
    position(headReason, head),
    `${how} ${MADE_BY_CHANGE[headReason]}; it is judged as source at the base ref, so it stays in scope`,
  );
  if (headReason === "generated" || headReason === "minified") {
    return { reason: null, finding: error, unmeasurable: null };
  }
  return {
    reason: headReason,
    finding: error,
    unmeasurable: headReason === "too-large" ? "WF-E320" : "WF-E319",
  };
}

/**
 * R-WD6 and R-WD7. `base` is the base version's bytes (`undefined` when the file is new in the
 * change). `language` selects the text rule (P4-W5 for Python).
 */
export function decideContent(
  path: string,
  base: Buffer | undefined,
  head: Buffer | undefined,
  context: ContentContext,
  language: Language | null = null,
): ContentDecision {
  const headReason = head === undefined ? null : contentReason(head, language);
  if (base === undefined) {
    if (headReason === null || head === undefined || !context.underSourceRoot) {
      return { reason: headReason, finding: null, unmeasurable: null };
    }
    if (context.replaces !== null) {
      return madeByChange(
        path,
        headReason,
        head,
        `this change deletes ${context.replaces}, which was source at the base ref, and adds ${path}, which is`,
      );
    }
    const warn = finding(
      path,
      "warn",
      position(headReason, head),
      `this change adds ${path} under a source directory, but it is excluded as ${headReason}; check that it is not hand-written source`,
    );
    return { reason: headReason, finding: warn, unmeasurable: null };
  }
  const baseReason = contentReason(base, language);
  if (baseReason !== null || headReason === null || head === undefined) {
    return { reason: baseReason, finding: null, unmeasurable: null };
  }
  return madeByChange(path, headReason, head, `this change makes ${path}`);
}

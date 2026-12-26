/**
 * Display text for a mutant (02 §2.4.4, 02 §3.1, TC-MUT-054): `original`/`replacement` are the
 * span texts (one line, ≤160 chars) and `lineText` holds the full source line(s) of the span and
 * their mutated version (≤3 lines × 160 chars). No string carries a C0/C1 control other than the
 * line breaks between `lineText` lines (02 §3.1 invariant 7); tabs become spaces and every other
 * control is shown as `\xNN` / `\u{NNNN}`.
 */
import { isUnprintable } from "../core/errors.ts";
import { type LineIndex, lineEnd, lineOf, lineStart } from "../core/lines.ts";

export const MAX_SNIPPET = 160;
export const MAX_LINES = 3;
const ELLIPSIS = "…";

/** Replaces tabs with a space and any other control with a visible escape. */
export function printableText(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\t") {
      out += " ";
    } else if (isUnprintable(code)) {
      out +=
        code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
    } else {
      out += char;
    }
  }
  return out;
}

/** At most `max` characters; a longer text keeps its start and ends with `…`. */
export function clip(text: string, max = MAX_SNIPPET): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}${ELLIPSIS}`;
}

/** One-line span text for `original` / `replacement`. */
export function snippet(text: string): string {
  return clip(printableText(text.replace(/\s*\r?\n\s*/g, " ")));
}

/** A window of at most MAX_SNIPPET characters that keeps `column` (0-based) visible. */
function windowed(line: string, column: number): string {
  if (line.length <= MAX_SNIPPET) {
    return line;
  }
  const from = Math.max(0, Math.min(column - 40, line.length - (MAX_SNIPPET - 1)));
  const head = from > 0 ? ELLIPSIS : "";
  const room = MAX_SNIPPET - head.length;
  const body = line.slice(from, from + room);
  return from + room < line.length
    ? `${head}${body.slice(0, room - 1)}${ELLIPSIS}`
    : `${head}${body}`;
}

function shape(text: string, column: number): string {
  const lines = text.split("\n").map((l) => printableText(l.replace(/\r$/, "")));
  return lines
    .slice(0, MAX_LINES)
    .map((l, i) => windowed(l, i === 0 ? column : 0))
    .join("\n");
}

export function lineTextFor(
  index: LineIndex,
  start: number,
  end: number,
  replacement: string,
): { original: string; mutated: string } {
  const first = lineOf(index, start);
  const last = lineOf(index, Math.max(start, end - 1));
  const from = lineStart(index, first);
  const to = Math.max(end, lineEnd(index, last));
  const text = index.text;
  const column = start - from;
  return {
    original: shape(text.slice(from, to), column),
    mutated: shape(`${text.slice(from, start)}${replacement}${text.slice(end, to)}`, column),
  };
}

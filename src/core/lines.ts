/**
 * Line arithmetic on decoded source text, using git's notion of a line: only `\n` ends a line,
 * and a `\r` before it belongs to the line ending. Changed-line numbers come from git, so
 * positions must be computed the same way, not from a parser's own line counting (which also
 * treats a lone `\r`, U+2028 and U+2029 as line breaks).
 */

export interface LineIndex {
  /** Offsets where each line starts; `starts[0]` is 0. */
  readonly starts: readonly number[];
  readonly text: string;
}

export function lineIndex(text: string): LineIndex {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return { starts, text };
}

/** 1-based line of an offset. */
export function lineOf(index: LineIndex, offset: number): number {
  let lo = 0;
  let hi = index.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((index.starts[mid] ?? 0) <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo + 1;
}

/** 1-based column (UTF-16 code units) of an offset. */
export function columnOf(index: LineIndex, offset: number): number {
  return offset - (index.starts[lineOf(index, offset) - 1] ?? 0) + 1;
}

/** Offset of the start of a 1-based line. */
export function lineStart(index: LineIndex, line: number): number {
  return index.starts[line - 1] ?? index.text.length;
}

/** Offset just past the last character of a 1-based line, before its `\r\n` or `\n`. */
export function lineEnd(index: LineIndex, line: number): number {
  const next = index.starts[line];
  if (next === undefined) {
    return index.text.length;
  }
  const end = next - 1;
  return end > 0 && index.text[end - 1] === "\r" && end - 1 >= lineStart(index, line)
    ? end - 1
    : end;
}

/** Text of a 1-based line without its line ending. */
export function lineTextOf(index: LineIndex, line: number): string {
  return index.text.slice(lineStart(index, line), lineEnd(index, line));
}

/** True when any value of the ascending list `sorted` lies in `[from, to]`. */
export function anyInRange(sorted: readonly number[], from: number, to: number): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] ?? 0) < from) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < sorted.length && (sorted[lo] ?? 0) <= to;
}

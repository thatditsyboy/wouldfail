/**
 * Pure parsers for git's diff output (02 §2.2.2, SEC-73). No IO: every function takes bytes
 * and returns data, so the parsers can be fuzzed directly (TC-DIF-020).
 *
 * - `--raw -z` and `--numstat -z` give NUL-separated, unquoted paths and are authoritative.
 * - The `-U0` patch gives changed lines. Its paths may be C-quoted (`"b/\303\251.ts"`) and get
 *   a trailing TAB when they contain a space; both are decoded before comparing.
 * Malformed input throws WouldfailError (WF-E401): a mismatch is never silently mis-scoped.
 */
import { WouldfailError } from "../core/errors.ts";

export interface RawEntry {
  readonly oldMode: string;
  readonly newMode: string;
  /** `A`, `M`, `D`, `R`, `T`, ... (score digits stripped). */
  readonly status: string;
  readonly path: string;
  readonly oldPath: string | null;
}

export interface NumstatEntry {
  readonly path: string;
  readonly oldPath: string | null;
  readonly binary: boolean;
}

export interface PatchSection {
  /** New-side path (`+++ b/...`, `rename to`, or the header), `null` for a deletion section. */
  readonly path: string | null;
  /** Old-side path (`--- a/...`, `rename from`, or the header), `null` for an addition section. */
  readonly oldPath: string | null;
  /** Added lines on the new side, ascending. */
  readonly added: readonly number[];
}

function malformed(what: string): never {
  throw new WouldfailError("WF-E401", `internal error: unexpected git output (${what})`);
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes path bytes. Invalid UTF-8 keeps a visible marker so SEC-20 rejects the path. */
export function decodePath(bytes: Buffer): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function splitZ(buf: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    malformed("missing NUL terminator");
  }
  return parts;
}

/** Parses `git diff --raw -z`. */
export function parseRawZ(buf: Buffer): RawEntry[] {
  const parts = splitZ(buf);
  const out: RawEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const meta = (parts[i++] ?? Buffer.alloc(0)).toString("latin1");
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])(\d*)$/.exec(meta);
    if (match === null) {
      malformed(`raw line ${JSON.stringify(meta.slice(0, 80))}`);
    }
    const status = match[3] ?? "";
    const first = parts[i++];
    if (first === undefined) {
      malformed("raw entry without a path");
    }
    let oldPath: string | null = null;
    let path = decodePath(first);
    if (status === "R" || status === "C") {
      const second = parts[i++];
      if (second === undefined) {
        malformed("rename without a new path");
      }
      oldPath = path;
      path = decodePath(second);
    }
    out.push({ oldMode: match[1] ?? "", newMode: match[2] ?? "", status, path, oldPath });
  }
  return out;
}

/** Parses `git diff --numstat -z`. `-\t-` means binary. */
export function parseNumstatZ(buf: Buffer): NumstatEntry[] {
  const parts = splitZ(buf);
  const out: NumstatEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++] ?? Buffer.alloc(0);
    const tab1 = head.indexOf(9);
    const tab2 = tab1 === -1 ? -1 : head.indexOf(9, tab1 + 1);
    if (tab2 === -1) {
      malformed("numstat entry without two tabs");
    }
    const added = head.subarray(0, tab1).toString("latin1");
    const deleted = head.subarray(tab1 + 1, tab2).toString("latin1");
    if (!/^(\d+|-)$/.test(added) || !/^(\d+|-)$/.test(deleted)) {
      malformed("numstat counts");
    }
    const binary = added === "-" && deleted === "-";
    const rest = head.subarray(tab2 + 1);
    if (rest.length > 0) {
      out.push({ path: decodePath(rest), oldPath: null, binary });
      continue;
    }
    const from = parts[i++];
    const to = parts[i++];
    if (from === undefined || to === undefined) {
      malformed("numstat rename without paths");
    }
    out.push({ path: decodePath(to), oldPath: decodePath(from), binary });
  }
  return out;
}

const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** C-unquotes a `"..."` token (raw bytes held as latin1 characters) into bytes. */
function unquote(token: string): Buffer {
  if (!token.startsWith('"') || !token.endsWith('"') || token.length < 2) {
    malformed("unterminated quoted path");
  }
  const out: number[] = [];
  const body = token.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i] ?? "";
    if (c !== "\\") {
      out.push(c.charCodeAt(0) & 0xff);
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
    if (octal !== null) {
      out.push(Number.parseInt(octal[0], 8) & 0xff);
      i += 3;
    } else if (ESCAPES[next] !== undefined) {
      out.push(ESCAPES[next] ?? 0);
      i += 1;
    } else {
      malformed("bad escape in quoted path");
    }
  }
  return Buffer.from(out);
}

/** Decodes a path token that may be C-quoted, with an optional `a/` or `b/` prefix. */
export function decodeToken(text: string, prefix: "a/" | "b/" | null): string | null {
  const token = text.endsWith("\t") ? text.slice(0, -1) : text;
  if (token === "/dev/null") {
    return null;
  }
  const bytes = token.startsWith('"') ? unquote(token) : Buffer.from(token, "latin1");
  if (prefix === null) {
    return decodePath(bytes);
  }
  if (!bytes.subarray(0, 2).equals(Buffer.from(prefix))) {
    malformed(`path without the ${prefix} prefix`);
  }
  return decodePath(bytes.subarray(2));
}

/**
 * Decodes a `---`/`+++` path token: C-quoting with octal escapes, the trailing TAB git adds after
 * names with a space, and `/dev/null` (returns `null`).
 */
export function decodeHeaderPath(text: string, prefix: "a/" | "b/"): string | null {
  return decodeToken(text, prefix);
}

/** End index (inclusive) of a quoted token starting at 0, honouring backslash escapes. */
function quotedEnd(text: string): number {
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
    } else if (text[i] === '"') {
      return i;
    }
  }
  return malformed("unterminated quoted path");
}

/**
 * Paths from `diff --git a/X b/Y`. Unquoted names with spaces are ambiguous unless both sides are
 * equal, which is the only case where git prints no `---`/`+++`/`rename` lines for an unquoted
 * name (mode-only changes, binary files). Returns nulls when it cannot tell.
 */
export function parseGitHeader(rest: string): { a: string | null; b: string | null } {
  if (rest.startsWith('"')) {
    const end = quotedEnd(rest);
    return {
      a: decodeToken(rest.slice(0, end + 1), "a/"),
      b: decodeToken(rest.slice(end + 2), "b/"),
    };
  }
  const quotedB = rest.lastIndexOf(' "b/');
  if (rest.endsWith('"') && quotedB !== -1) {
    return {
      a: decodeToken(rest.slice(0, quotedB), "a/"),
      b: decodeToken(rest.slice(quotedB + 1), "b/"),
    };
  }
  const half = (rest.length - 1) / 2;
  const a = rest.slice(0, half);
  const b = rest.slice(half + 1);
  if (
    Number.isInteger(half) &&
    rest[half] === " " &&
    a.startsWith("a/") &&
    b.startsWith("b/") &&
    a.slice(2) === b.slice(2)
  ) {
    return { a: decodeToken(a, "a/"), b: decodeToken(b, "b/") };
  }
  return { a: null, b: null };
}

const BOM = "ï»¿";

function stripEol(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

interface HunkState {
  newLine: number;
  oldLine: number;
  /** First removed line at old line 1 (for the BOM check). */
  firstRemoved: string | null;
}

function parseHunkHeader(line: string): { old: number; next: number } {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (match === null) {
    malformed("hunk header");
  }
  return { old: Number(match[1]), next: Number(match[3]) };
}

interface SectionState {
  header: { a: string | null; b: string | null };
  /** `undefined` = no `---`/`+++` line; `null` = `/dev/null`. */
  minus: string | null | undefined;
  plus: string | null | undefined;
  renameFrom: string | null;
  renameTo: string | null;
  added: number[];
  hunk: HunkState | null;
}

function finish(state: SectionState): PatchSection {
  const path = state.plus !== undefined ? state.plus : (state.renameTo ?? state.header.b);
  const oldPath = state.minus !== undefined ? state.minus : (state.renameFrom ?? state.header.a);
  return { path, oldPath, added: state.added };
}

function headerLine(line: string, state: SectionState): void {
  if (line.startsWith("--- ")) {
    state.minus = decodeToken(line.slice(4), "a/");
  } else if (line.startsWith("+++ ")) {
    state.plus = decodeToken(line.slice(4), "b/");
  } else if (line.startsWith("rename from ")) {
    state.renameFrom = decodeToken(line.slice("rename from ".length), null);
  } else if (line.startsWith("rename to ")) {
    state.renameTo = decodeToken(line.slice("rename to ".length), null);
  } else if (line.startsWith("@@ ")) {
    const header = parseHunkHeader(line);
    state.hunk = { newLine: header.next, oldLine: header.old, firstRemoved: null };
  }
}

/**
 * Parses a `-U0 --src-prefix=a/ --dst-prefix=b/` patch into one section per `diff --git`. A type
 * change (file to symlink and back) gives two sections for one path; the caller pairs sections
 * to raw entries by path. A line-1 pair that differs only by a UTF-8 BOM (or a trailing CR) is
 * not a change (N-W40-1).
 */
export function parsePatch(buf: Buffer): PatchSection[] {
  const lines = buf.toString("latin1").split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const sections: PatchSection[] = [];
  let state: SectionState | null = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (state !== null) {
        sections.push(finish(state));
      }
      state = {
        header: parseGitHeader(line.slice("diff --git ".length)),
        minus: undefined,
        plus: undefined,
        renameFrom: null,
        renameTo: null,
        added: [],
        hunk: null,
      };
    } else if (state === null) {
      malformed("content before the first diff header");
    } else if (state.hunk === null || line.startsWith("@@ ")) {
      headerLine(line, state);
    } else {
      consumeHunkLine(line, state.hunk, state.added);
    }
  }
  if (state !== null) {
    sections.push(finish(state));
  }
  return sections;
}

function consumeHunkLine(line: string, hunk: HunkState, added: number[]): void {
  const mark = line[0];
  if (mark === "+") {
    const content = stripEol(line.slice(1));
    const bomOnly =
      hunk.newLine === 1 &&
      hunk.firstRemoved !== null &&
      (content.startsWith(BOM) ? content.slice(BOM.length) : content) ===
        (hunk.firstRemoved.startsWith(BOM)
          ? hunk.firstRemoved.slice(BOM.length)
          : hunk.firstRemoved);
    if (!bomOnly) {
      added.push(hunk.newLine);
    }
    hunk.newLine++;
  } else if (mark === "-") {
    if (hunk.oldLine === 1) {
      hunk.firstRemoved = stripEol(line.slice(1));
    }
    hunk.oldLine++;
  } else if (mark === " " || line.length === 0) {
    // A context line; `diff.suppressBlankEmpty` prints a blank context line as an empty line.
    hunk.newLine++;
    hunk.oldLine++;
  }
  // `\ No newline at end of file` carries no change.
}

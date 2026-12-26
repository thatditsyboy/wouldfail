/**
 * The markdown channels (SEC-10, SEC-11, 02 §2.12): the PR comment and the step summary. An
 * untrusted string reaches markdown only through `codeSpan` (inline) or `fence` (a block), so it
 * never becomes HTML, a link, an autolink, a mention or a cross-reference (rationale: SEC-10 step
 * 7). Links are built only by `permalink`, from validated parts (SEC-11, FR-107).
 */
import { CAPS, cap, sanitize } from "./escape.ts";

const BACKTICK_RUN = /`+/g;

function longestRun(text: string, pattern: RegExp): number {
  let longest = 0;
  for (const match of text.matchAll(pattern)) {
    longest = Math.max(longest, match[0].length);
  }
  return longest;
}

export interface SpanOptions {
  /** Length cap in code points (SEC-12); default: a path. */
  readonly max?: number;
  /** Inside a GFM table cell: `|` must not end the cell (SEC-10 step 4). */
  readonly table?: boolean;
}

/**
 * An inline code span (SEC-10 steps 2 to 4). The delimiter is one backtick longer than the
 * longest backtick run inside, and the content is padded with a space when it starts or ends with
 * a backtick or would lose a space to CommonMark's stripping rule.
 *
 * In a table cell every `|` is written `\|`, which GFM removes before inline parsing. A backslash
 * right before a `|` would itself be read as an escape by the table parser and could end the
 * cell, so such a backslash is shown as `\u{5C}` instead.
 */
export function codeSpan(text: string, options: SpanOptions = {}): string {
  let body = cap(sanitize(text, "markdown-code-span"), options.max ?? CAPS.path);
  if (body.length === 0) {
    return "` `";
  }
  if (options.table === true) {
    body = body.replace(/\\(?=\|)/g, "\\u{5C}").replaceAll("|", "\\|");
  }
  const fence = "`".repeat(longestRun(body, BACKTICK_RUN) + 1);
  const pad =
    body.startsWith("`") ||
    body.endsWith("`") ||
    (body.startsWith(" ") && body.endsWith(" ") && body.trim().length > 0)
      ? " "
      : "";
  return `${fence}${pad}${body}${pad}${fence}`;
}

/** Info strings a fence may carry: a fixed enum, never derived from input (SEC-10 step 5). */
export type FenceInfo = "" | "text" | "diff" | "ts" | "py";

/**
 * A fenced block (SEC-10 step 5): backticks, one longer than the longest run anywhere in the body
 * and at least 3, so no body line can close it. Lines are sanitised one by one; the caller caps
 * the number of lines.
 */
export function fence(lines: readonly string[], info: FenceInfo = "text"): string {
  const body = lines.map((line) => sanitize(line, "markdown-fence")).join("\n");
  const ticks = "`".repeat(Math.max(3, longestRun(body, BACKTICK_RUN) + 1));
  return `${ticks}${info}\n${body}\n${ticks}`;
}

// ---- permalinks (SEC-11, FR-107) -------------------------------------------------------------

export interface PermalinkContext {
  /** `GITHUB_SERVER_URL`, e.g. `https://github.com`. */
  readonly server: string;
  /** `owner/repo`. */
  readonly repo: string;
  /** The PR head SHA, 40 hex. Never a branch name (FR-107). */
  readonly sha: string;
  /** The PR's changed-file list (SEC-08); a path outside it gets no link. Omit to skip the check. */
  readonly files?: readonly string[];
}

const SERVER = /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$/;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const SEGMENT_SAFE = /^[A-Za-z0-9._~-]$/;

/** SEC-20, the parts a reporter can check without the filesystem. */
export function isSafeRepoPath(path: string): boolean {
  if (path.length === 0 || [...path].length > CAPS.path || path.startsWith("/")) {
    return false;
  }
  if (/^[A-Za-z]:/.test(path) || path.includes("\\")) {
    return false;
  }
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0xd800 && code <= 0xdfff)) {
      return false;
    }
  }
  return path
    .split("/")
    .every(
      (segment) => segment !== "" && segment !== "." && segment !== ".." && segment !== ".git",
    );
}

/** Every byte outside `[A-Za-z0-9._~-]` is percent-encoded, so `(`, `)` and spaces never appear. */
function encodeSegment(segment: string): string {
  let out = "";
  for (const char of segment) {
    if (SEGMENT_SAFE.test(char)) {
      out += char;
    } else {
      for (const byte of Buffer.from(char, "utf8")) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    }
  }
  return out;
}

/**
 * `https://<server>/<owner>/<repo>/blob/<40-hex>/<encoded path>#L<line>`, or `null` when any part
 * fails validation (then the caller renders a plain code span, FR-107).
 */
export function permalink(context: PermalinkContext, path: string, line: number): string | null {
  const server = context.server.replace(/\/+$/, "");
  if (
    !SERVER.test(server) ||
    !REPO.test(context.repo) ||
    !SHA.test(context.sha) ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !isSafeRepoPath(path) ||
    (context.files !== undefined && !context.files.includes(path))
  ) {
    return null;
  }
  const encoded = path.split("/").map(encodeSegment).join("/");
  return `${server}/${context.repo}/blob/${context.sha}/${encoded}#L${line}`;
}

/** A location cell: a code span, linked when a permalink can be built (FR-107). */
export function locationCell(
  context: PermalinkContext | null,
  path: string,
  line: number,
  shown: string,
): string {
  const span = codeSpan(shown, { table: true, max: CAPS.path + 8 });
  const url = context === null ? null : permalink(context, path, line);
  return url === null ? span : `[${span}](${url})`;
}

/**
 * The agent channel (SEC-55, 03 §2.2): the message a coding agent reads. Trusted parts hold only
 * constants, integers, enum words and safe-charset paths; every repository-derived string goes
 * into one fenced data block through `agentField`, one row per line.
 */
import { createHash } from "node:crypto";
import { CAPS, sanitize } from "./escape.ts";

/** SEC-55: paths shown to an agent outside the data block must match this charset. */
const SAFE_PATH = /^[A-Za-z0-9._/@+-]{1,200}$/;
const IDENTIFIER = /^[A-Za-z_$<][A-Za-z0-9_$.<>]*$/;

/**
 * Names the paths that fail the SEC-55 charset as `<path #n (unprintable)>`, numbered in the
 * order they are first seen, so the same report always gives the same numbers.
 */
export class PathNamer {
  readonly #numbers = new Map<string, number>();
  /** Shown form -> the path it stands for, so two paths never read the same (BT-16 headroom). */
  readonly #shown = new Map<string, string>();

  /**
   * The path as the agent sees it. A safe path longer than `max` bytes (with `reserve` bytes kept
   * for a `:line` suffix) is shortened in the middle, keeping the first folder and the file name;
   * the full path is in the full report. Two different paths never get the same shortened form.
   */
  name(path: string, reserve = 0): string {
    if (SAFE_PATH.test(path) && !path.split("/").includes("..")) {
      return this.#short(path, Math.max(16, CAPS.agentPath - reserve));
    }
    let n = this.#numbers.get(path);
    if (n === undefined) {
      n = this.#numbers.size + 1;
      this.#numbers.set(path, n);
    }
    return `<path #${n} (unprintable)>`;
  }

  #short(path: string, max: number): string {
    // Safe paths are ASCII, so characters are bytes here.
    if (path.length <= max) {
      return this.#claim(path, path) ?? path;
    }
    const segs = path.split("/");
    const first = segs[0] ?? "";
    for (let k = 1; k < segs.length - 1; k++) {
      const form = `${first}/${ELLIPSIS}/${segs.slice(-k).join("/")}`;
      if (byteLength(form) > max) {
        break;
      }
      const claimed = this.#claim(form, path);
      if (claimed !== null) {
        return claimed;
      }
    }
    // The file name alone is too long, or every form is taken: keep the end, and if even that
    // collides, a short digest of the full path tells the two apart.
    const tail = `${ELLIPSIS}${path.slice(-(max - byteLength(ELLIPSIS)))}`;
    const claimed = this.#claim(tail, path);
    if (claimed !== null) {
      return claimed;
    }
    const tag = `#${createHash("sha256").update(path).digest("hex").slice(0, 6)}`;
    return `${ELLIPSIS}${tag}${path.slice(-(max - byteLength(ELLIPSIS) - tag.length))}`;
  }

  /** `form` if it is free or already stands for `path`, else null. */
  #claim(form: string, path: string): string | null {
    const owner = this.#shown.get(form);
    if (owner === undefined) {
      this.#shown.set(form, path);
      return form;
    }
    return owner === path ? form : null;
  }
}

const ELLIPSIS = "…";
const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * `text` cut to at most `max` UTF-8 bytes on a code point boundary, with `…` when cut. Evidence
 * and messages can be multi-byte, where 80 characters can be 320 bytes (BT-16 headroom).
 */
export function capBytes(text: string, max: number): string {
  if (byteLength(text) <= max) {
    return text;
  }
  const room = max - byteLength(ELLIPSIS);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = byteLength(ch);
    if (used + size > room) {
      break;
    }
    out += ch;
    used += size;
  }
  return `${out}${ELLIPSIS}`;
}

/**
 * One data-block field: SEC-13, one line, capped in UTF-8 bytes (03 §2.2: 80 for code, 120 for
 * test IDs; BT-16 headroom counts bytes, not characters).
 */
export function agentField(text: string, max: number = CAPS.agentField): string {
  return capBytes(sanitize(text, "agent-data-block").replace(/ {2,}/g, " ").trim(), max);
}

/** A function name: identifier characters only and at most 60, else omitted (03 §2.2). */
export function agentFunction(name: string): string | null {
  return name.length > 0 && name.length <= CAPS.agentFunction && IDENTIFIER.test(name)
    ? name
    : null;
}

/**
 * Code quoted inside a data-block row (a probe's operands): wrapped in single backticks for the
 * reader. Safe only inside the fenced data block, whose fence is longer than any backtick run.
 */
export function agentCode(text: string): string {
  return `\`${text}\``;
}

/** `agentCode` undone: the words of a probe sentence without its code marks (DX-4 test names). */
export function withoutCodeMarks(text: string): string {
  return text.replaceAll("`", "");
}

/** The file part of a test ID (`test/a.test.ts > suite > name`, `tests/test_a.py::test_x`). */
export function testFileOf(id: string): string {
  const cut = [" > ", "::"].map((sep) => id.indexOf(sep)).filter((i) => i > 0);
  return cut.length === 0 ? id : id.slice(0, Math.min(...cut));
}

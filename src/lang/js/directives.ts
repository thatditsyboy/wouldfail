/**
 * Inline suppression comments (FR-82, 02 §2.4.2 step 3, R20):
 *  - `// wouldfail-ignore-next-line: <reason>` covers the next non-blank, non-comment line;
 *  - a trailing `// wouldfail-ignore: <reason>` covers its own line.
 * Block comments work the same way. A directive without a reason is still reported (T09 makes
 * it an error) but never suppresses. Coverage and mutation pragmas (`istanbul ignore`,
 * `c8 ignore`, `v8 ignore`, `Stryker disable`) are deliberately not recognised.
 */
import type { Comment } from "@babel/types";
import { type LineIndex, lineOf } from "../../core/lines.ts";
import type { Directive } from "../../core/mutant-types.ts";

const NEXT_LINE = /^wouldfail-ignore-next-line(?![\w-])(.*)$/s;
const SAME_LINE = /^wouldfail-ignore(?![\w-])(.*)$/s;

/** `: reason` → the reason; anything else (no colon, empty reason) → null (reasonless). */
function reasonOf(rest: string): string | null {
  const trimmed = rest.trim();
  if (!trimmed.startsWith(":")) {
    return null;
  }
  const reason = trimmed.slice(1).replace(/\s+/g, " ").trim();
  return reason === "" ? null : reason;
}

/** Lines (1-based) that hold any character outside comments and whitespace. */
export function codeLines(index: LineIndex, comments: readonly Comment[]): ReadonlySet<number> {
  const out = new Set<number>();
  const text = index.text;
  const sorted = [...comments].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  let c = 0;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const comment = sorted[c];
    if (comment !== undefined && i >= (comment.start ?? 0)) {
      const end = comment.end ?? i;
      for (let j = i; j < end; j++) {
        if (text[j] === "\n") {
          line++;
        }
      }
      i = end - 1;
      c++;
      continue;
    }
    const char = text[i];
    if (char === "\n") {
      line++;
    } else if (char !== undefined && !/\s/.test(char)) {
      out.add(line);
    }
  }
  return out;
}

export function directives(index: LineIndex, comments: readonly Comment[]): Directive[] {
  const code = codeLines(index, comments);
  const last = index.starts.length;
  const out: Directive[] = [];
  for (const comment of comments) {
    const body = comment.value.replace(/^\s*\*?\s*/, "").trimEnd();
    const line = lineOf(index, comment.start ?? 0);
    const next = NEXT_LINE.exec(body);
    if (next !== null) {
      let target = lineOf(index, Math.max(comment.start ?? 0, (comment.end ?? 1) - 1)) + 1;
      while (target <= last && !code.has(target)) {
        target++;
      }
      out.push({ line, target, kind: "next-line", reason: reasonOf(next[1] ?? "") });
      continue;
    }
    const same = SAME_LINE.exec(body);
    if (same !== null) {
      out.push({ line, target: line, kind: "same-line", reason: reasonOf(same[1] ?? "") });
    }
  }
  return out;
}

/**
 * Inline suppression comments in Python (FR-82, 02 §2.4.2 step 3, R20), the `#` form of the
 * TS/JS directives: `# wouldfail-ignore-next-line: <reason>` covers the next code line, a
 * trailing `# wouldfail-ignore: <reason>` its own line. A directive without a reason never
 * suppresses. `# pragma: no cover` and `# pragma: no mutate` are deliberately not recognised
 * (TC-MUT-029).
 *
 * Comments are found with a small lexer that knows string literals (single, triple, any prefix),
 * so a `#` inside a string is never a comment.
 */
import type { Directive } from "../../core/mutant-types.ts";

const NEXT_LINE = /^wouldfail-ignore-next-line(?![\w-])(.*)$/s;
const SAME_LINE = /^wouldfail-ignore(?![\w-])(.*)$/s;

function reasonOf(rest: string): string | null {
  const trimmed = rest.trim();
  if (!trimmed.startsWith(":")) {
    return null;
  }
  const reason = trimmed.slice(1).replace(/\s+/g, " ").trim();
  return reason === "" ? null : reason;
}

interface Scan {
  readonly comments: ReadonlyArray<{ readonly line: number; readonly body: string }>;
  /** Lines holding anything but whitespace and comments. */
  readonly code: ReadonlySet<number>;
  readonly lines: number;
}

function scan(text: string): Scan {
  const comments: Array<{ line: number; body: string }> = [];
  const code = new Set<number>();
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\n") {
      line++;
      i++;
    } else if (c === "#") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      comments.push({ line, body: text.slice(i + 1, stop).replace(/\r$/, "") });
      i = stop;
    } else if (c === '"' || c === "'") {
      const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      code.add(line);
      i += quote.length;
      while (i < text.length && !text.startsWith(quote, i)) {
        if (text[i] === "\\") {
          i++;
        }
        if (text[i] === "\n") {
          if (quote.length === 1) {
            break;
          }
          line++;
          code.add(line);
        }
        i++;
      }
      i += text.startsWith(quote, i) ? quote.length : 0;
    } else {
      if (!/\s/.test(c)) {
        code.add(line);
      }
      i++;
    }
  }
  return { comments, code, lines: line };
}

export function pythonDirectives(text: string): Directive[] {
  const { comments, code, lines } = scan(text);
  const out: Directive[] = [];
  for (const { line, body } of comments) {
    const trimmed = body.trim();
    const next = NEXT_LINE.exec(trimmed);
    if (next !== null) {
      let target = line + 1;
      while (target <= lines && !code.has(target)) {
        target++;
      }
      out.push({ line, target, kind: "next-line", reason: reasonOf(next[1] ?? "") });
      continue;
    }
    const same = SAME_LINE.exec(trimmed);
    if (same !== null) {
      out.push({ line, target: line, kind: "same-line", reason: reasonOf(same[1] ?? "") });
    }
  }
  return out;
}

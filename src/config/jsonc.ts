/**
 * Strict JSONC reader for wouldfail.config.json (02 §3.2, SEC-60, SEC-70).
 *
 * JSON plus `//` and `/* *\/` comments and trailing commas. Nothing is evaluated. Objects are
 * created with a null prototype so a `__proto__` key is an ordinary key (the validator then
 * rejects it). Duplicate keys are an error: a later value silently overriding an earlier one
 * would hide a loosened threshold from review. Errors carry a 1-based line and column.
 */

export class JsoncError extends Error {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "JsoncError";
    this.line = line;
    this.column = column;
  }
}

const MAX_DEPTH = 64;

class Reader {
  private pos = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  fail(message: string, at = this.pos): never {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < at && i < this.text.length; i++) {
      if (this.text[i] === "\n") {
        line++;
        lineStart = i + 1;
      }
    }
    throw new JsoncError(message, line, at - lineStart + 1);
  }

  skip(): void {
    for (;;) {
      const c = this.text[this.pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "﻿") {
        this.pos++;
      } else if (c === "/" && this.text[this.pos + 1] === "/") {
        const end = this.text.indexOf("\n", this.pos);
        this.pos = end === -1 ? this.text.length : end;
      } else if (c === "/" && this.text[this.pos + 1] === "*") {
        const end = this.text.indexOf("*/", this.pos + 2);
        if (end === -1) {
          this.fail("unterminated comment");
        }
        this.pos = end + 2;
      } else {
        return;
      }
    }
  }

  document(): unknown {
    this.skip();
    const value = this.value(0);
    this.skip();
    if (this.pos < this.text.length) {
      this.fail("unexpected content after the top-level value");
    }
    return value;
  }

  value(depth: number): unknown {
    if (depth > MAX_DEPTH) {
      this.fail("nesting is too deep");
    }
    const c = this.text[this.pos];
    if (c === "{") {
      return this.object(depth);
    }
    if (c === "[") {
      return this.array(depth);
    }
    if (c === '"') {
      return this.string();
    }
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) {
      return this.number();
    }
    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (this.text.startsWith(word, this.pos)) {
        this.pos += word.length;
        return value;
      }
    }
    return this.fail(
      c === undefined ? "unexpected end of file" : `unexpected character ${JSON.stringify(c)}`,
    );
  }

  object(depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    this.pos++;
    for (;;) {
      this.skip();
      if (this.text[this.pos] === "}") {
        this.pos++;
        return out;
      }
      const keyAt = this.pos;
      if (this.text[this.pos] !== '"') {
        this.fail("expected a quoted key or }");
      }
      const key = this.string();
      if (Object.hasOwn(out, key)) {
        this.fail(`duplicate key ${JSON.stringify(key)}`, keyAt);
      }
      this.skip();
      if (this.text[this.pos] !== ":") {
        this.fail("expected :");
      }
      this.pos++;
      this.skip();
      out[key] = this.value(depth + 1);
      this.skip();
      if (!this.separator("}")) {
        this.fail("expected , or }");
      }
    }
  }

  array(depth: number): unknown[] {
    const out: unknown[] = [];
    this.pos++;
    for (;;) {
      this.skip();
      if (this.text[this.pos] === "]") {
        this.pos++;
        return out;
      }
      out.push(this.value(depth + 1));
      this.skip();
      if (!this.separator("]")) {
        this.fail("expected , or ]");
      }
    }
  }

  /** Consumes `,` (a trailing one is fine) or leaves `close` for the caller. */
  separator(close: string): boolean {
    if (this.text[this.pos] === ",") {
      this.pos++;
      return true;
    }
    return this.text[this.pos] === close;
  }

  string(): string {
    const start = this.pos;
    this.pos++;
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined || c === "\n") {
        this.fail("unterminated string", start);
      }
      if (c === '"') {
        this.pos++;
        break;
      }
      if (c === "\\") {
        this.pos++;
      } else if (c < " ") {
        this.fail("control character in string");
      }
      this.pos++;
    }
    try {
      return JSON.parse(this.text.slice(start, this.pos)) as string;
    } catch {
      return this.fail("invalid escape in string", start);
    }
  }

  number(): number {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
      this.text.slice(this.pos, this.pos + 64),
    );
    if (match === null) {
      this.fail("invalid number");
    }
    this.pos += match[0].length;
    return Number(match[0]);
  }
}

/** Parses JSONC text. Throws JsoncError with a line and column on any syntax error. */
export function parseJsonc(text: string): unknown {
  return new Reader(text).document();
}

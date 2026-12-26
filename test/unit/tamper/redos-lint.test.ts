// TC-TMP-014 (SEC-72, AB-79): the tamper rules' own regexes are linear-time. Every regex literal
// and every `new RegExp("<literal>")` in the rule sources is parsed out with Babel and checked for
// nested quantifiers (star height above 1, the classic catastrophic-backtracking shape), then run
// on the 10,000-character cut of a 1 MB `aaaa…!` line, each within 100 ms.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { MAX_LINE_CHARS, rawLines, splitLines } from "../../../src/tamper/line-diff.ts";

const SRC = fileURLToPath(new URL("../../../src/", import.meta.url));

/** The rule sources: the engine, and the fact extractors whose patterns run on test text. */
function ruleSources(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : full.endsWith(".ts") ? [full] : [];
    });
  const lang = readdirSync(join(SRC, "lang", "js"))
    .filter((n) => /^(facts|assertions|test-calls|probes|static-config|ast-util)/.test(n))
    .map((n) => join(SRC, "lang", "js", n));
  return [...walk(join(SRC, "tamper")), ...lang, join(SRC, "lang", "py", "facts.ts")];
}

interface Found {
  readonly where: string;
  readonly pattern: string;
  readonly flags: string;
}

interface AstNode {
  readonly type?: string;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly pattern?: unknown;
  readonly flags?: unknown;
  readonly value?: unknown;
  readonly callee?: { readonly name?: string };
  readonly arguments?: readonly AstNode[];
}

function regexesOf(file: string): Found[] {
  const ast = parse(readFileSync(file, "utf8"), {
    sourceType: "module",
    plugins: ["typescript"],
  });
  const out: Found[] = [];
  const where = (node: AstNode) => `${relative(SRC, file)}:${node.loc?.start.line ?? 0}`;
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    if (Array.isArray(node)) {
      for (const n of node) {
        visit(n);
      }
      return;
    }
    const n = node as AstNode;
    if (n.type === "RegExpLiteral") {
      out.push({ where: where(n), pattern: String(n.pattern), flags: String(n.flags) });
    }
    const [pattern, flags] = n.arguments ?? [];
    if (
      n.type === "NewExpression" &&
      n.callee?.name === "RegExp" &&
      pattern?.type === "StringLiteral"
    ) {
      out.push({
        where: where(n),
        pattern: String(pattern.value),
        flags: typeof flags?.value === "string" ? flags.value : "",
      });
    }
    for (const [key, value] of Object.entries(n)) {
      if (key !== "loc" && key !== "start" && key !== "end") {
        visit(value);
      }
    }
  };
  visit(ast.program);
  return out;
}

const QUANTIFIER = /^(?:[*+?]|\{\d+(?:,\d*)?\})/;

/** A quantifier with no upper bound: the outer one of a catastrophic nesting. */
const UNBOUNDED = /^(?:[*+]|\{\d+,\})/;

/**
 * True when a group repeated without bound holds a quantifier itself (star height > 1). An
 * optional group (`(...)?`) or a bounded one cannot backtrack exponentially.
 */
function nestedQuantifier(pattern: string): boolean {
  const stack: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      inClass = c !== "]";
      continue;
    }
    const rest = pattern.slice(i + 1);
    if (c === "[") {
      inClass = true;
    } else if (c === "(") {
      stack.push(false);
      // A group prefix (`(?:`, `(?=`, `(?<name>`) is syntax, not a quantifier.
      const prefix = /^\?(?:<[A-Za-z_$][\w$]*>|<[=!]|[:=!])/.exec(rest);
      i += prefix?.[0].length ?? 0;
    } else if (c === ")") {
      const inner = stack.pop() ?? false;
      const quantified = QUANTIFIER.test(rest);
      if (inner && UNBOUNDED.test(rest)) {
        return true;
      }
      if (stack.length > 0 && (inner || quantified)) {
        stack[stack.length - 1] = true;
      }
    } else if (stack.length > 0 && QUANTIFIER.test(pattern.slice(i))) {
      stack[stack.length - 1] = true;
    }
  }
  return false;
}

describe("TC-TMP-014 rule regexes are linear-time", () => {
  const found = ruleSources().flatMap(regexesOf);

  it("the checker itself catches the classic shapes", () => {
    for (const bad of ["(a+)+$", "(x*)*", "(?:\\w+\\s?)*$", "((ab)*c)+", "(a{1,3}){2,}"]) {
      expect(nestedQuantifier(bad), bad).toBe(true);
    }
    for (const ok of ["^a+b*$", "(?:ab|cd)+", "[(+*]+", "\\(a+\\)+", "(a)(b+)", "(?:@\\w+:)?x"]) {
      expect(nestedQuantifier(ok), ok).toBe(false);
    }
  });

  it("finds the rule patterns, and none has nested quantifiers", () => {
    expect(found.length).toBeGreaterThan(100);
    expect(found.filter((r) => nestedQuantifier(r.pattern)).map((r) => r.where)).toEqual([]);
  });

  it("each pattern runs on a capped 1 MB `aaaa…!` line within 100 ms", () => {
    const line = `${"a".repeat(1_000_000)}!`;
    const [capped] = rawLines(line);
    expect(capped?.length).toBe(MAX_LINE_CHARS);
    expect(splitLines(`${line}\nb\n`).map((l) => l.length)).toEqual([MAX_LINE_CHARS, 1]);
    const slow: string[] = [];
    for (const r of found) {
      const re = new RegExp(r.pattern, r.flags.replace(/[gy]/g, ""));
      // Fastest of three runs, so a GC or scheduler pause on a loaded machine is not counted.
      let fastest = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        re.test(capped ?? "");
        fastest = Math.min(fastest, performance.now() - started);
      }
      if (fastest >= 100) {
        slow.push(r.where);
      }
    }
    expect(slow).toEqual([]);
  });
});

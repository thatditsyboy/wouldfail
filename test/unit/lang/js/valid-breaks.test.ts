/**
 * TC-MUT-098: every break the JS/TS generator makes on ordinary code is valid source: for Babel, which the
 * planner asks, and for esbuild, which stands in for what a test runner does with the file. A break
 * that does not parse is never run, so a change made only of such breaks is not measured (P3B-6).
 */
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { OPERATOR_PRIORITY } from "../../../../src/core/mutant-types.ts";
import { generateJs } from "../../../../src/lang/js/generate.ts";

const BODIES: Readonly<Record<string, readonly string[]>> = {
  "?? beside other operators": [
    "return a ?? b ?? c;",
    "return a ?? b ?? c ?? d;",
    "return (a || b) ?? c ?? d;",
    "return a ?? (b && c) ?? d;",
    "return (a ?? b ?? c) || d;",
    "return a?.x ?? b?.[0] ?? c?.();",
    "return a ?? (b ?? (c ?? d));",
    "const v = { ...(a ?? b ?? {}), k: `${a ?? b ?? 1}` }; return v;",
    "return f(a ?? b ?? 0, ...(c ?? d ?? []));",
    "return a /* one */ ?? /* two */ b // three\n    ?? c;",
    "return !(a ?? b ?? c);",
    "return (a ?? b ?? c) > 0 ? a ?? b ?? 1 : 2;",
  ],
  "signs and powers": [
    "return (-a) ** 2 + b;",
    "return a ** -b;",
    "return 2 ** a * 3;",
    "return a - -b;",
    "return a + +b;",
    "return a - --b;",
    "return -a - 1;",
    "return a * -1 / b;",
    "return a++ + ++b;",
    "return 1 - .5;",
    "return a / b / c;",
    "return a % -b;",
  ],
  "regular expressions and slashes": [
    "return a / 2 > /x/.exec(b).index;",
    "return a * /[*/]/.lastIndex;",
    "return b.replace(/a+/g, '') + 1;",
  ],
  functions: [
    "return [a].map((v) => ({ v, ok: v > 1 }));",
    "return () => ({});",
    "const g = async () => { return await a; }; return g;",
    "function* g() { return yield a; } return g;",
    "if (a) return; else return b;",
    "return (a, b);",
    "return function () { return true; };",
  ],
  statements: [
    "if (a) b(); else c();",
    "if (!a) { b(); } else if (c > 1) d();",
    "for (let i = 0; i < a.length; i++) b(i);",
    "for (;;) { if (a && b) break; b(); }",
    "outer: for (const x of a) { if (x === b) continue outer; c(x); }",
    "do { a--; } while (a > 0 && !b);",
    "switch (a) { case 1: return true; default: b(); }",
    "try { a(); } catch { b(); } finally { c(); }",
    "a(); b(), c();",
    "delete a.b; void a(); return typeof a === 'string';",
    "if (a in b || b instanceof c) return `${a > 1}`;",
    "let x = 1, y = -1; [x, y] = [y, x]; return x + y;",
    "return a ? b : c ? d : 0;",
    "return a, !b;",
    "new a(); throw new Error('x' + b);",
  ],
};

const CLASSES = [
  "export class A { #n = 0; static s = 1 > 0; get n() { return this.#n; } has(o) { return #n in o && o.#n > 1; } }",
  "export class B extends Object { constructor(a) { super(); this.a = a ?? 1; } static { B.x = true; } async *g() { yield 1 + 2; } }",
  "export default class { m = () => ({ ok: true }); }",
];

const TYPESCRIPT = [
  "export const f = <T,>(a: T, b: number) => (a as unknown as number) + b;",
  "export function g(a?: string, b?: string): string { return a! ?? b! ?? 'x'; }",
  "export function h(a: number | undefined, b: number | undefined) { return (a ?? b as number ?? 0) satisfies number; }",
  "export function k(x: unknown): x is string { return typeof x === 'string' && x.length > 0; }",
  "export enum E { A = 1 << 2, B = A | 1 }",
  "declare const dec: any;\n@dec({ on: true }) export class C { @dec() m(@dec(1 > 0) a = 1) { return a > 1; } }",
  "abstract class D { abstract m(): void; constructor(private readonly x = 1 + 1) {} n(): boolean { return this.x > 1; } }\nexport { D };",
  "export function o(a: string): number; export function o(a: number): number; export function o(a: any) { return a + 1; }",
];

const TSX = [
  "export const V = ({ a, b, c }: any) => a && b ? <p title={a ?? b ?? 'x'}>{a > 1 && <b>{c ?? 0}</b>}</p> : null;",
  "export function W(p: any) { if (!p.on) return <></>; return <i {...p} n={p.n + 1}>{p.x ? 'y' : \"n\"}</i>; }",
];

const FILES: ReadonlyArray<readonly [string, string]> = [
  ...Object.entries(BODIES).flatMap(([group, bodies]) =>
    bodies.map(
      (body) => [`${group}: ${body}`, `export function f(a, b, c, d) {\n  ${body}\n}\n`] as const,
    ),
  ),
  ...CLASSES.map((source) => [source, `${source}\n`] as const),
];

const LOADERS = { js: "js", ts: "ts", tsx: "tsx" } as const;

function invalid(ext: keyof typeof LOADERS, source: string): string[] {
  const changed = source.split("\n").map((_, i) => i + 1);
  const options = { operators: new Set(OPERATOR_PRIORITY), skipCalls: [] };
  const found = generateJs(`src/a.${ext}`, source, changed, options);
  if (found.kind !== "ok") {
    throw new Error(`the sample itself does not parse: ${found.message}`);
  }
  const esbuild = (text: string) => {
    const experimentalDecorators = true;
    transformSync(text, {
      loader: LOADERS[ext],
      logLevel: "silent",
      tsconfigRaw: { compilerOptions: { experimentalDecorators } },
    });
  };
  esbuild(source);
  const out: string[] = [];
  for (const c of found.candidates) {
    const text = source.slice(0, c.start) + c.replacement + source.slice(c.end);
    try {
      esbuild(text);
      if (found.validate?.(text) !== true) {
        throw new Error("Babel");
      }
    } catch {
      out.push(`${c.operator}: ${text}`);
    }
  }
  return out;
}

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
/** The bench corpus, and this repository's reporters' shared helpers for longer real files. */
const TREES = ["bench/corpus/fixtures", "src/render"];
const CORPUS = TREES.flatMap((tree) =>
  (readdirSync(join(ROOT, tree), { recursive: true }) as string[])
    .filter((name) => [".js", ".ts"].includes(extname(name)) && !name.includes("node_modules"))
    .map((name) => join(tree, name)),
);

describe("every break is valid source", () => {
  it("in every corpus file", () => {
    expect(CORPUS.length).toBeGreaterThan(50);
    for (const file of CORPUS) {
      const ext = extname(file) === ".js" ? "js" : "ts";
      expect(invalid(ext, readFileSync(join(ROOT, file), "utf8")), file).toEqual([]);
    }
  }, 120_000);

  it.each(FILES)("%s", (_name, source) => {
    expect(invalid("js", source)).toEqual([]);
    expect(
      invalid("ts", source.replace("(a, b, c, d)", "(a: any, b: any, c: any, d: any)")),
    ).toEqual([]);
  });

  it.each(TYPESCRIPT)("TypeScript: %s", (source) => {
    expect(invalid("ts", `${source}\n`)).toEqual([]);
  });

  it.each(TSX)("TSX: %s", (source) => {
    expect(invalid("tsx", `${source}\n`)).toEqual([]);
  });
});

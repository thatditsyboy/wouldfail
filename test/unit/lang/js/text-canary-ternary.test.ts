// PE-52 (self-ternary): where `(0, x)` is off (TypeScript under jest, which rejects it: TS2695), a
// read of a name the file binds, in a slot TypeScript does not narrow on, is written
// `(x === x ? x : x)`. The claims: only those slots and names are touched, the value is the same
// value for every x (NaN included), and strict tsc, 5.9 and 7, types the result as it typed x.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { textCanaryText } from "../../../../src/lang/js/text-canary.ts";

const ROOT = dirname(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))));
const edit = (src: string, wrap = false) =>
  textCanaryText("src/a.ts", src, [{ line: 1, endLine: 1 }], { wrap })?.text ?? null;

describe("where the self-ternary is written", () => {
  it.each([
    ["function f(x) { return x; }", "function f(x) { return (x === x ? x : x); }"],
    ["const y = 1; const z = y;", "const y = 1; const z = (y === y ? y : y);"],
    ["function f(x) { return x + 1; }", "function f(x) { return (x === x ? x : x) + 1; }"],
    [
      "function f(x: number): number { return x * 2; }",
      "function f(x: number): number { return (x === x ? x : x) * 2; }",
    ],
    [
      "import { q } from './q'; export const r = [q];",
      "import { q } from './q'; export const r = [(q === q ? q : q)];",
    ],
  ])("%s becomes %s", (from, to) => {
    expect(edit(from)).toBe(to);
  });

  it.each([
    "function f(x) { if (x) { return 1; } return 0; }", // a condition: TypeScript narrows there
    "function f(x) { g(x); }", // a call argument: an overload may narrow on it
    "function f(x) { return x && 1; }", // the left of && narrows the right
    "function f() { return undefinedGlobal; }", // not bound here: may be a global with a getter
    "const a = [b];", // not bound here either
  ])("%s is left as it is", (src) => {
    expect(edit(src)).toBe(src);
  });

  // PE-54 item 4: bound at module level or in the read's own function chain, nowhere else.
  const lastLine = (src: string) => {
    const n = src.split("\n").length;
    return (
      textCanaryText("src/a.ts", src, [{ line: n, endLine: n }], { wrap: false })?.text ?? null
    );
  };
  it.each([
    ["const k = 1;\nfunction f() { return k; }", "function f() { return (k === k ? k : k); }"],
    ["function h() {}\nfunction f() { return h; }", "function f() { return (h === h ? h : h); }"],
    [
      "function f(x) {\n  return function () { return x; }; }",
      "  return function () { return (x === x ? x : x); }; }",
    ],
    [
      "const q = function self() {\n  return self; };",
      "  return (self === self ? self : self); };",
    ],
    ["class C {}\nexport const c = [C];", "export const c = [(C === C ? C : C)];"],
  ])("a name bound in the read's chain: %j", (src, line) => {
    expect(lastLine(src)?.split("\n").at(-1)).toBe(line);
  });

  it.each([
    "function a(document) { return 1; }\nfunction b() { return document; }",
    "function a() { const g = 1; return 1; }\nfunction b() { return g; }",
    "const q = function self() { return 1; };\nfunction f() { return self; }",
    "function a() { try {} catch (e) { return 1; } }\nfunction b() { return e; }",
  ])("a name bound only in another function is left as it is: %j", (src) => {
    expect(lastLine(src)).toBe(src);
  });

  it("is never used where `(0, x)` is on (no type checker runs there)", () => {
    expect(edit("function f(x) { return x; }", true)).toBe("function f(x) { return (0, x); }");
  });
});

describe("the value is the same value (PE-52 behaviour claim)", () => {
  const sym = Symbol("s");
  const obj = { valueOf: () => 1 };
  it.each([
    ["NaN", Number.NaN],
    ["-0", -0],
    ["undefined", undefined],
    ["null", null],
    ["a symbol", sym],
    ["an object with valueOf", obj],
    ["a BigInt", 41n],
    ["a string", "40"],
  ])("%s", (_name, value) => {
    const self = new Function("x", "return (x === x ? x : x);") as (x: unknown) => unknown;
    expect(Object.is(self(value), value)).toBe(true);
  });
});

const TSC = {
  "5.9": join(ROOT, "node_modules", "typescript59", "bin", "tsc"),
  "7": join(ROOT, "node_modules", "typescript", "bin", "tsc"),
} as const;

/** Every slot the ternary is written in, with types TypeScript must keep as they were. */
const ORIGINAL = [
  'type K = "a" | "b";',
  "enum E { A, B }",
  "declare const s: unique symbol;",
  'const lit = "a" as const;',
  "export function r1<T>(x: T): T { return x; }",
  "export function r2(x: K): K { return x; }",
  "export function r3(x: string | null): number { if (x !== null) { const y = x; return y.length; } return 0; }",
  "export function r4(x: number): number { let n = 0; n = x; return n * 2 + [x][0]!; }",
  "export function r5(e: E): E { return e; }",
  "export const t: typeof s = s;",
  "export function r6(x: { a: 1 } | { b: 2 }): { a: 1 } | { b: 2 } { const v = x; return v; }",
  'export const m: "a" = lit;',
].join("\n");
const t = (n: string) => `(${n} === ${n} ? ${n} : ${n})`;
const TERNARY = ORIGINAL.replace(
  "return x; }\nexport function r2",
  `return ${t("x")}; }\nexport function r2`,
)
  .replace("(x: K): K { return x; }", `(x: K): K { return ${t("x")}; }`)
  .replace("const y = x;", `const y = ${t("x")};`)
  .replace(
    "n = x; return n * 2 + [x][0]!;",
    `n = ${t("x")}; return ${t("n")} * 2 + [${t("x")}][0]!;`,
  )
  .replace("return e;", `return ${t("e")};`)
  .replace("= s;", `= ${t("s")};`)
  .replace("const v = x;", `const v = ${t("x")};`)
  .replace("= lit;", `= ${t("lit")};`);

describe("strict tsc types the ternary as it typed the name", () => {
  it("covers every slot of the original", () => {
    expect(TERNARY.match(/ === /g)?.length).toBe(10);
  });

  for (const [version, tsc] of Object.entries(TSC)) {
    it(`TypeScript ${version} accepts both files under --strict`, () => {
      const dir = mkdtempSync(join(tmpdir(), "ternary-ts-"));
      try {
        writeFileSync(join(dir, "orig.ts"), `${ORIGINAL}\n`);
        writeFileSync(join(dir, "ternary.ts"), `${TERNARY}\n`);
        execFileSync(
          process.execPath,
          [
            tsc,
            "--strict",
            "--noEmit",
            "--target",
            "es2022",
            join(dir, "orig.ts"),
            join(dir, "ternary.ts"),
          ],
          // Outside the repository, so no tsconfig.json is in the way (TS 7 refuses files then).
          { stdio: "pipe", cwd: dir },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

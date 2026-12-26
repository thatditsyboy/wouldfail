// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are JS sources under test, so they hold template syntax as data
// MUT: the skip list (06a TC-MUT-021..025, 027, 029, 078, 091; FR-11, 02 §2.4.1, PLAN §3.6.3,
// R-QA26) and parser plugin selection (TC-MUT-064).
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { changeOf, mutantsOf, onLine, triples } from "../../../harness/mutants.ts";

const inFn = (body: string) => `export function f(a, b, n, x, xs, arr) {\n${body}\n}\n`;

describe("skip list", () => {
  it("TC-MUT-021 a logging call line gives no mutant", () => {
    expect(onLine(mutantsOf(inFn('console.log("total", a + b);')), 2)).toEqual([]);
  });

  it("TC-MUT-022 the logger family and skipCalls: no anchor in the arguments, no delete", () => {
    for (const call of [
      "logger.info(a + b);",
      "log.warn(a > b);",
      "logging.error(a && b);",
      "print(a - b);",
      "debug(a === b);",
      "this.logger.info(a + 1);",
    ]) {
      expect(mutantsOf(inFn(call)), call).toEqual([]);
    }
    expect(mutantsOf(inFn("metrics.inc(a + b);")).length).toBeGreaterThan(0);
    expect(
      mutantsOf(inFn("metrics.inc(a + b);"), "src/a.js", { skipCalls: ["metrics.*"] }),
    ).toEqual([]);
  });

  it("TC-MUT-099 an assignment in a logging or assertion call is ordinary code", () => {
    const edits = (body: string) =>
      mutantsOf(inFn(body), "src/a.js")
        .map((m) => m.lineText.mutated)
        .sort();
    expect(edits("console.log(x = a + 1);")).toEqual([
      "console.log(x = a + 2);",
      "console.log(x = a - 1);",
    ]);
    expect(edits("log.info(x += n * 2);")).toEqual([
      "log.info(x += n * 3);",
      "log.info(x += n / 2);",
      "log.info(x -= n * 2);",
    ]);
    expect(edits("logger.debug(x ??= b(a > n));")).toEqual(["logger.debug(x ??= b(a >= n));"]);
    expect(edits("invariant((x = a * n) > 0, `x ${a + n}`);")).toEqual([
      "invariant((x = a / n) > 0, `x ${a + n}`);",
    ]);
    // At any depth, and in its own call again only the assignment.
    expect(edits("console.log({ s: [a + 1, (x = a - n)] });")).toEqual([
      "console.log({ s: [a + 1, (x = a + n)] });",
    ]);
    expect(edits("console.log((x = console.log(a + 1, (b = a - n))));")).toEqual([
      "console.log((x = console.log(a + 1, (b = a + n))));",
    ]);
    expect(edits("console.log(arr[a + n]++);")).toEqual(["console.log(arr[a - n]++);"]);
  });

  it("TC-MUT-099 clean twin: plain arguments stay skipped, with the reason", () => {
    const uncovered = (body: string) =>
      changeOf({ files: { "src/a.js": inFn(body) }, changed: { "src/a.js": [2] } }).files[0]
        ?.uncovered;
    for (const [body, reason] of [
      ['console.log("t", a + b);', "logging"],
      ["log.info(`${a * n}`, { a: a > b });", "logging"],
      ["invariant(a > b, a + b);", "assertion"],
      ["assert.ok(a === b);", "assertion"],
      // No operator breaks `++` or `--`, here or in a statement of its own.
      ["console.log(n++);", "no-mutable-code"],
      ["invariant(--n);", "no-mutable-code"],
    ] as const) {
      expect(mutantsOf(inFn(body), "src/a.js"), body).toEqual([]);
      expect(uncovered(body), body).toEqual([{ line: 2, reason }]);
    }
  });

  it("TC-MUT-023 no mutation inside string literals or template text; ${a + b} is mutated", () => {
    expect(mutantsOf(inFn('const s = "a + b > c && true";'), "src/a.js")).toEqual([]);
    expect(mutantsOf(inFn("const s = `a + b > c`;"), "src/a.js")).toEqual([]);
    const tpl = mutantsOf(inFn("const s = `sum ${a + b}`;"), "src/a.js");
    expect(triples(tpl)).toEqual(["arithmetic + -> -"]);
    expect(tpl[0]?.lineText.mutated).toBe("const s = `sum ${a - b}`;");
  });

  it("TC-MUT-024 imports, exports-from, require() and import() arguments give no mutants", () => {
    const src = [
      'import x from "./x";',
      'export { y } from "./y";',
      'export * from "./z";',
      "export async function f(a) {",
      '  const m = require("./m" + (a ? 1 : 2));',
      '  const n = await import("./n" + (a > 1 ? "a" : "b"));',
      '  require("./setup");',
      "}",
      "",
    ].join("\n");
    expect(mutantsOf(src)).toEqual([]);
  });

  it("TC-MUT-025 type-only syntax gives no mutants", () => {
    const src = [
      "interface I { a: 1 | 2; b: true }",
      "type T = [1, 2] | (true extends boolean ? 1 : 0);",
      "enum E { A = 1 + 2, B = A << 1 }",
      "declare const D: number;",
      "declare function g(x: 3): boolean;",
      "declare module 'm' { const z: 1; function h(a: 2): 3; }",
      "export function f(foo: unknown, x: Array<3>): x is never {",
      "  return <number>foo;",
      "}",
      "",
    ].join("\n");
    expect(mutantsOf(src, "src/a.ts").filter((m) => m.operator !== "return")).toEqual([]);
    expect(triples(mutantsOf(src, "src/a.ts"))).toEqual(["return <number>foo -> undefined!"]);
  });

  it("TC-MUT-027 top-level literal constants are skipped; function code is not (P4-R3)", () => {
    for (const decl of [
      "const MAX_RETRIES = 3;",
      "export const LIMIT = -1;",
      "const T = `plain`;",
      "const L = [1, 2];",
      "const O = { a: 1, b: [true] };",
      "const MS = 60 * 1000;",
      "let FLAG = true;",
    ]) {
      expect(mutantsOf(decl), decl).toEqual([]);
    }
    // P4-R3: `constant` mutates only inside function bodies, so a top-level call argument gets
    // none (QA amends the row's `compute(3)` expectation); the same call in a function does.
    expect(triples(mutantsOf("const X = compute(3);\n"))).toEqual([]);
    expect(triples(mutantsOf("const X = compute(n > 3);\n"))).toEqual(["boundary > -> >="]);
    expect(
      triples(mutantsOf("export function g() {\n  return compute(3);\n}\n", "src/a.js")),
    ).toEqual(["return compute(3) -> undefined", "constant 3 -> 4"]);
    expect(triples(mutantsOf("export function g(y) {\n  return 3 * y;\n}\n"))).toContain(
      "arithmetic * -> /",
    );
  });

  it("TC-MUT-029 coverage and mutation pragmas are not honoured", () => {
    for (const pragma of [
      "/* istanbul ignore next */",
      "/* c8 ignore next */",
      "/* v8 ignore next */",
      "// pragma: no cover",
      "// Stryker disable next-line all",
      "// pragma: no mutate",
    ]) {
      const m = mutantsOf(inFn(`${pragma}\n  if (a > b) g();`));
      expect(
        m.some((x) => x.operator === "boundary" && x.status === "not-run"),
        pragma,
      ).toBe(true);
    }
  });
});

describe("constant must-not-mutate (TC-MUT-078, TC-MUT-091)", () => {
  const constants = (src: string, path = "src/a.ts", config = {}) =>
    triples(mutantsOf(src, path, config).filter((m) => m.operator === "constant"));

  it("TC-MUT-078 constant, TS/JS must-not-mutate", () => {
    expect(constants("const MAX_RETRIES = 3;\nexport const LIMIT = 1000;\n")).toEqual([]);
    for (const body of [
      "for (let i = 0; i < n; i += 1) g(i);",
      "return arr[0] + xs[1];",
      'return "10" + `p ${"x"}`;',
      "return x > 0.5;",
      "return x > 10n;",
      "console.log(1);",
      'logger.info("x", 2);',
      "expect(f(1)).toBe(2);",
      "assert(x > 1);",
    ]) {
      expect(constants(inFn(body)), body).toEqual([]);
    }
    expect(constants("export function f(n = 3) {\n  return n;\n}\n")).toEqual([]);
    expect(
      constants(
        "enum E { A = 1 }\nexport function g(x: 0 | 1): [1, 2] {\n  return h(x);\n}\ntype T = [1, 2];\n",
      ),
    ).toEqual([]);
    expect(constants("export async function f() {\n  return import(`./x${1 + 1}`);\n}\n")).toEqual(
      [],
    );
    expect(
      constants(inFn("if (x > 3) g(4);"), "src/a.ts", { "operators.constant": false }),
    ).toEqual([]);
  });

  it("P4-R3 constant mutants only inside function bodies", () => {
    const top =
      "if (x > 3) go(4);\nexport class K {\n  size = n * 2;\n  m(a) { return a > 5; }\n}\n";
    expect(constants(top, "src/a.js")).toEqual(["constant 5 -> 6"]);
    const arrow = "export const f = (a) => a > 7;\n";
    expect(constants(arrow, "src/a.js")).toEqual(["constant 7 -> 8"]);
  });

  it("TC-MUT-091 constants in logging, strings and type-only positions never; template expressions yes", () => {
    for (const body of [
      'console.log("n", n + 1);',
      "logger.warn(`retry ${n + 1}`);",
      "debug(x > 3);",
      'const s = "3 items";',
      "const p = `page 2`;",
      "const y = x as 3;",
      "const z = x satisfies Foo<1>;",
      "let w: 1 | 2;",
      "const b: Box<3> = x;",
    ]) {
      expect(constants(inFn(body)), body).toEqual([]);
    }
    const tpl = mutantsOf(inFn("return `page ${n + 1}`;"), "src/a.ts").filter(
      (m) => m.operator === "constant",
    );
    expect(triples(tpl)).toEqual(["constant 1 -> 2"]);
    expect(tpl[0]?.lineText.mutated).toBe("return `page ${n + 2}`;");
  });
});

describe("parsing", () => {
  it("TC-MUT-064 plugin selection: TS casts and legacy decorators, TSX and JS JSX parse", () => {
    const ts =
      "@dec()\nexport class A {\n  @prop() p = 1;\n  m(x) {\n    return <number>x > 1;\n  }\n}\n";
    expect(mutantsOf(ts, "src/a.ts").length).toBeGreaterThan(0);
    const tsx = "export const C = (p: { n: number }) => <div>{p.n > 1 ? 'a' : 'b'}</div>;\n";
    expect(mutantsOf(tsx, "src/c.tsx").some((m) => m.operator === "boundary")).toBe(true);
    const jsx = "export const C = (p) => <div>{p.n > 1 && 'a'}</div>;\n";
    expect(mutantsOf(jsx, "src/c.jsx").some((m) => m.operator === "boundary")).toBe(true);
    expect(mutantsOf(jsx, "src/c.js").some((m) => m.operator === "boundary")).toBe(true);
    const cjs = "const x = require('x');\nreturn x > 1;\n";
    expect(mutantsOf(cjs, "src/c.cjs").some((m) => m.operator === "boundary")).toBe(true);
  });
});

describe("BT-2 strings (OQ-04)", () => {
  it("no mutant span lies inside a string literal; return may replace a whole string", () => {
    const src = [
      "export function f(a, b, n) {",
      "  g(\"a < b && c === d || 1 + 2\", `x > y ${a < b} z - 1`, 'true');",
      '  if (a === "3 > 2") return "n + 1 > 0";',
      "  return `${n * 2} > 3`;",
      "}",
      "",
    ].join("\n");
    const ast = parse(src, { sourceType: "module" });
    const strings: Array<[number, number]> = [];
    const walk = (node: unknown): void => {
      if (node === null || typeof node !== "object") {
        return;
      }
      const n = node as { type?: string; start?: number; end?: number };
      if (n.type === "StringLiteral" || n.type === "TemplateElement") {
        strings.push([n.start ?? 0, n.end ?? 0]);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== "loc") {
          (Array.isArray(value) ? value : [value]).forEach(walk);
        }
      }
    };
    walk(ast.program);
    const mutants = mutantsOf(src, "src/a.js");
    expect(mutants.length).toBeGreaterThan(5);
    for (const m of mutants) {
      const { start, end } = m.patch;
      for (const [s, e] of strings) {
        const inside = start >= s && end <= e && !(start === s && end === e);
        const crosses = start < e && end > s && !(start <= s && end >= e);
        expect(inside || crosses, `${m.operator} ${m.original}`).toBe(false);
      }
    }
    const whole = mutants.filter((m) => m.operator === "return" && m.original.startsWith('"'));
    expect(whole.map((m) => m.replacement)).toEqual(['""']);
  });
});

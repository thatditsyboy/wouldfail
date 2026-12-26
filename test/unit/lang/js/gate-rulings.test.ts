// Phase 2 gate review fixes in the JS front end (plan/reviews/phase-2.md; PLAN §3.6.12 P2-W1,
// P2-W3, P2-W5 M1; QA C5 TC-MUT-092).
import { describe, expect, it } from "vitest";
import { OPERATOR_PRIORITY } from "../../../../src/core/mutant-types.ts";
import { generateJs } from "../../../../src/lang/js/generate.ts";
import { changeOf, mutantsOf, triples } from "../../../harness/mutants.ts";

const ALL = { operators: new Set(OPERATOR_PRIORITY), skipCalls: [] as string[] };

describe("TC-MUT-095 P2-W1 skip contexts stop at function boundaries (review B1)", () => {
  const shapes = [
    "  return log.wrap(() => { if (qty > limit) return limit * 2; return qty * 3 + 1; });",
    "  return assertReady(cfg).then(() => { const n = cfg.n > 10 ? cfg.n - 1 : cfg.n + 1; store.put(n); return n * 2; });",
    "  return debug(() => (a > b ? a - b : b - a));",
    "  return invariant(a >= 0 && b >= 0, () => a * b + 1);",
  ];

  it.each(shapes.map((s, i) => [i + 1, s]))(
    "shape %i: code in a callback is mutated",
    (_, line) => {
      const src = `export function f(qty, limit, cfg, store, a, b) {\n${line}\n}\n`;
      const mutants = mutantsOf(src, "src/a.js");
      const inner = mutants.filter((m) => m.operator !== "return" || !m.original.includes("=>"));
      expect(inner.length).toBeGreaterThan(2);
      expect(mutants.some((m) => m.operator === "boundary" || m.operator === "arithmetic")).toBe(
        true,
      );
    },
  );

  it("the call's own arguments stay skipped, and the lines are counted with their reason", () => {
    const src = [
      "export function f(a, b) {",
      "  console.log(a + 1, () => a * 2);",
      '  assert.equal(a > b, true, "msg");',
      "  expect(a + b).not.toBe(3);",
      "  logger.info(",
      "    a - b,",
      "  );",
      "}",
      "",
    ].join("\n");
    const found = generateJs("src/a.js", src, [2, 3, 4, 5, 6, 7], ALL);
    if (found.kind !== "ok") {
      throw new Error("parse");
    }
    const triplesOf = found.candidates.map((c) => `${c.operator} ${src.slice(c.start, c.end)}`);
    expect(triplesOf).toEqual(["arithmetic *", "constant 2"]);
    expect(found.uncovered).toEqual([
      { line: 3, reason: "assertion" },
      { line: 4, reason: "assertion" },
      { line: 5, reason: "logging" },
      { line: 6, reason: "logging" },
      { line: 7, reason: "logging" },
    ]);
  });

  it("exact assertion forms only: names that start with assert are ordinary code", () => {
    const del = (body: string) =>
      triples(mutantsOf(`export function f(a, b) {\n  ${body}\n}\n`, "src/a.js")).filter((t) =>
        t.startsWith("delete"),
      );
    expect(del("assertReady(a).then(b);")).toEqual(["delete assertReady(a).then(b); -> ;"]);
    expect(del("assertOk(a > b);")).toEqual(["delete assertOk(a > b); -> ;"]);
    expect(
      triples(mutantsOf("export function f(a, b) {\n  assertOk(a > b);\n}\n", "src/a.js")),
    ).toContain("boundary > -> >=");
    for (const call of [
      "assert(a > b);",
      "assert.ok(a > b);",
      "assert.strict.equal(a, b + 1);",
      "invariant(a > b);",
      "expect(a > b).toBe(true);",
      "console.assert(a > b);",
    ]) {
      expect(mutantsOf(`export function f(a, b) {\n  ${call}\n}\n`, "src/a.js"), call).toEqual([]);
    }
  });

  it("a file whose every changed line is context-skipped is listed with that reason (P2-W4)", () => {
    const change = changeOf({
      files: {
        "src/log.js": 'export function f(a) {\n  console.log("n", a + 1);\n}\n',
        "src/types.ts": "export interface I {\n  a: 1 | 2;\n}\n",
        "src/plain.js": "export function g(o) {\n  const at = o.indexOf('@');\n}\n",
        "src/blank.js": "\n// only a comment\n",
      },
      changed: {
        "src/log.js": [2],
        "src/types.ts": [1, 2, 3],
        "src/plain.js": [2],
        "src/blank.js": [1, 2],
      },
    });
    const reasons = Object.fromEntries(change.files.map((f) => [f.path, f.reason]));
    expect(reasons).toEqual({
      "src/blank.js": "no changed code",
      "src/log.js": "skipped: logging",
      "src/plain.js": "no mutable code",
      "src/types.ts": "skipped: type-only",
    });
  });
});

describe("TC-SCP-047 P2-W3 parser plugins (review B3)", () => {
  it.each([
    [
      "accessor (decoratorAutoAccessors)",
      "src/a.ts",
      "export class A {\n  accessor rate = 2;\n  m(a: number) { return a > 1; }\n}\n",
    ],
    [
      "import defer",
      "src/a.ts",
      'import defer * as ns from "./x";\nexport function f(a: number) { return a > ns.n; }\n',
    ],
    [
      "import source",
      "src/a.ts",
      'import source wasm from "./x.wasm";\nexport function f(a: number) { return a > 1; }\n',
    ],
    [
      "08 and 017 in a module",
      "src/a.ts",
      "export function f(a: number) {\n  return a > 08 && a < 017;\n}\n",
    ],
    [
      "TC39 decorators in TS",
      "src/a.ts",
      "export @dec class A {\n  m(a: number) { return a > 1; }\n}\n",
    ],
    [
      "TC39 decorators in JS",
      "src/a.js",
      "@dec class A {\n  m(a) { return a > 1; }\n}\nexport { A };\n",
    ],
    [
      "legacy parameter decorators",
      "src/a.ts",
      "export class A {\n  m(@inj a: number) { return a > 1; }\n}\n",
    ],
    [
      "Flow annotations in JS",
      "src/a.js",
      "// @flow\nexport function f(a: number): boolean {\n  return a > 1;\n}\n",
    ],
    [
      "using declarations",
      "src/a.ts",
      "export function f(a: number) {\n  using r = open();\n  return a > 1;\n}\n",
    ],
  ])("%s parses and is mutated", (_, path, src) => {
    const change = changeOf({ files: { [path]: src } });
    expect(change.parseErrors).toEqual([]);
    expect(change.plan.mutants.some((m) => m.operator === "boundary")).toBe(true);
  });

  it("legacy octal mutants are validated with the same plugin set", () => {
    const m = mutantsOf("export function f(a: number) {\n  return a > 08;\n}\n");
    expect(triples(m.filter((x) => x.operator === "constant"))).toEqual(["constant 08 -> 9"]);
    expect(m.every((x) => x.status !== "invalid")).toBe(true);
  });
});

describe("TC-MUT-096 P2-W5 M1 numeric inference", () => {
  it("locals initialised from numeric literals or arithmetic, and for-of over number[], are numeric", () => {
    const src = [
      "export function mean(xs: number[]): number {",
      "  let sum = 0;",
      "  for (const x of xs) sum += x;",
      "  const n = xs.length;",
      "  const avg = sum / n;",
      "  return avg + sum;",
      "}",
      "",
    ].join("\n");
    const arith = triples(mutantsOf(src).filter((m) => m.operator === "arithmetic"));
    expect(arith).toEqual(["arithmetic += -> -=", "arithmetic / -> *", "arithmetic + -> -"]);
    const untyped = "export function f(s, t) {\n  let u = s;\n  return u + t;\n}\n";
    expect(mutantsOf(untyped).filter((m) => m.operator === "arithmetic")).toEqual([]);
  });
});

describe("P2-W7 constant on local numeric initialisers", () => {
  const constants = (src: string, path = "src/a.ts") =>
    triples(mutantsOf(src, path).filter((m) => m.operator === "constant"));

  it("a local's numeric initialiser inside a function body is mutated", () => {
    expect(constants("export function f() {\n  let sum = 0;\n  return g(sum);\n}\n")).toEqual([
      "constant 0 -> 1",
    ]);
    const neg = mutantsOf("export function f() {\n  const floor = -1;\n  return g(floor);\n}\n");
    expect(neg.find((m) => m.operator === "constant")?.lineText.mutated).toBe(
      "  const floor = -2;",
    );
    expect(
      constants("export const f = () => {\n  var k = 0x10;\n  return k;\n};\n", "src/a.js"),
    ).toEqual(["constant 0x10 -> 0x11"]);
  });

  it("module level, for-init, defaults, destructuring defaults and class fields stay unmutated", () => {
    for (const src of [
      "let total = 0;\nexport function f() {\n  return total;\n}\n",
      "export function f(xs) {\n  for (let i = 0; i < xs; i++) g(i);\n}\n",
      "export function f(n = 3) {\n  return n;\n}\n",
      "export function f(o) {\n  const { a = 3 } = o;\n  return a;\n}\n",
      "export class A {\n  size = 4;\n}\n",
      'export function f() {\n  const s = "5";\n  const r = 0.5;\n  return [s, r];\n}\n',
    ]) {
      expect(constants(src, "src/a.js"), src).toEqual([]);
    }
  });
});

describe("TC-MUT-092 throw deletion (P4-R1, QA C5)", () => {
  const thrown = (src: string, path: string, config = {}) =>
    mutantsOf(src, path, config).filter(
      (m) => m.operator === "delete" && m.original.startsWith("throw"),
    );

  it.each(["src/a.ts", "src/a.js"])(
    "%s: block and braceless if, arrow body, switch case, rethrow",
    (path) => {
      const src = [
        "export function f(a, e0) {",
        '  if (a) { throw new Error("block"); }',
        '  if (!a) throw new Error("braceless");',
        "  const g = () => { throw e0; };",
        "  switch (a) {",
        '    case 1: throw new RangeError("one");',
        '    default: throw new Error("other");',
        "  }",
        "  try { g(); } catch (e) { throw e; }",
        "}",
        "",
      ]
        .join("\n")
        .replace("f(a, e0)", path.endsWith(".ts") ? "f(a: number, e0: Error)" : "f(a, e0)");
      const m = thrown(src, path);
      expect(m.map((x) => x.lineText.mutated)).toEqual([
        "  if (a) { ; }",
        "  if (!a) ;",
        "  const g = () => { ; };",
        "    case 1: ;",
        "    default: ;",
        "  try { g(); } catch (e) { ; }",
      ]);
      expect(m.every((x) => x.replacement === ";" && x.status === "not-run")).toBe(true);
      expect(thrown(src, path, { "operators.delete": false })).toEqual([]);
    },
  );
});

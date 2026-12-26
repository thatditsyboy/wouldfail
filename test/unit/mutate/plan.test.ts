// MUT: suppression, equivalence, dedupe, validation and identity (06a TC-MUT-048..055, 058..060,
// 090; FR-13, FR-14, FR-82, FR-83, R20, R-QA26, 02 §2.4.2, §2.4.4).
import { describe, expect, it } from "vitest";
import { FINGERPRINT_PATTERN } from "../../../src/mutate/fingerprint.ts";
import { changeOf, mutantsOf, planOf, triples } from "../../harness/mutants.ts";

const big = { maxMutants: 1000, maxMutantsPerLine: 8 };

describe("identity", () => {
  it("TC-MUT-048 fingerprint format", () => {
    const m = mutantsOf(
      "export function f(a, b) {\n  if (a <= b && a !== 0) g(a + 1, true);\n  return a;\n}\n",
      "src/a.js",
    );
    expect(new Set(m.map((x) => x.operator)).size).toBeGreaterThanOrEqual(8);
    for (const x of m) {
      expect(x.fingerprint).toMatch(FINGERPRINT_PATTERN);
      expect(x.fingerprint.startsWith(`src/a.js#${x.operator}#`)).toBe(true);
    }
  });

  it("TC-MUT-049 a fingerprint is stable when lines are inserted above", () => {
    const body = Array.from({ length: 40 }, (_, i) => `  x${i} = y${i};`).join("\n");
    const src = `export function f(a, b) {\n${body}\n  if (a < b) return 1;\n}\n`;
    const before = mutantsOf(src, "src/a.js").find((m) => m.operator === "boundary");
    const after = mutantsOf(`\n\n\n${src}`, "src/a.js").find((m) => m.operator === "boundary");
    expect(before?.line).toBe(42);
    expect(after?.line).toBe(45);
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });

  it("TC-MUT-050 stability matrix: whitespace, other edits, file and function renames", () => {
    const fp = (src: string, path = "src/a.js") =>
      mutantsOf(src, path).find((m) => m.operator === "negate")?.fingerprint;
    const base = fp("export function f(a, b) {\n  if (a < b) g();\n  h();\n}\n");
    expect(fp("export function f(a, b) {\n  if (a   <\n b) g();\n  h();\n}\n")).toBe(base);
    expect(fp("export function f(a, b) {\n  if (a < b) g();\n  k(1);\n}\n")).toBe(base);
    expect(fp("export function f(a, b) {\n  if (a < b) g();\n  h();\n}\n", "src/b.js")).not.toBe(
      base,
    );
    expect(fp("export function g2(a, b) {\n  if (a < b) g();\n  h();\n}\n")).not.toBe(base);
  });

  it("TC-MUT-051 occurrence disambiguates identical mutants in one function", () => {
    const m = mutantsOf("export function f(a, b) {\n  g(a < b);\n  h(a < b);\n}\n", "src/a.js");
    const boundary = m.filter((x) => x.operator === "boundary");
    expect(boundary).toHaveLength(2);
    expect(new Set(boundary.map((x) => x.fingerprint)).size).toBe(2);
    expect(new Set(m.map((x) => x.fingerprint)).size).toBe(m.length);
  });

  it("TC-MUT-052 the function field names the enclosing scope", () => {
    const src = [
      "export class Cart {",
      "  total(a) { return a > 1; }",
      "}",
      "export function outer(a) {",
      "  function inner(b) { return b > 2; }",
      "  return [1].map(function (c) { return c > 3; });",
      "}",
      "export const arrow = (d) => d > 4;",
      "if (top > 5) go();",
      "",
    ].join("\n");
    const fns = Object.fromEntries(
      mutantsOf(src, "src/a.js")
        .filter((m) => m.operator === "boundary")
        .map((m) => [m.line, m.function]),
    );
    expect(fns).toEqual({
      2: "Cart.total",
      5: "outer.inner",
      6: "outer.<anonymous>",
      8: "arrow",
      9: "<module>",
    });
  });

  it("TC-MUT-053 ids are m1…mN, contiguous, sorted by (file, line, column, operator, replacement)", () => {
    const plan = planOf({
      files: {
        "src/b.js":
          "export function f(a, b) {\n  // wouldfail-ignore-next-line: covered elsewhere\n  if (a > b) g();\n  return a < b ? 1 : 0;\n}\n",
        "src/a.js": "export function f(a, b) {\n  return a + (b * 0);\n}\n",
      },
      config: { maxMutants: 3 },
    });
    const ids = plan.mutants.map((m) => m.id);
    expect(ids).toEqual(ids.map((_, i) => `m${i + 1}`));
    const keys = plan.mutants.map((m) => [m.file, m.line, m.column, m.operator, m.replacement]);
    const sorted = [...keys].sort((x, y) => {
      for (let i = 0; i < x.length; i++) {
        const a = x[i] as string | number;
        const b = y[i] as string | number;
        if (a !== b) {
          return typeof a === "number"
            ? a - (b as number)
            : Buffer.compare(Buffer.from(a), Buffer.from(String(b)));
        }
      }
      return 0;
    });
    expect(keys).toEqual(sorted);
    expect(plan.mutants.some((m) => m.status === "ignored")).toBe(true);
    expect(new Set(plan.mutants.map((m) => m.fingerprint)).size).toBe(plan.mutants.length);
  });
});

describe("validation, suppression, equivalence", () => {
  it("TC-MUT-055 / TC-CLS-001 a syntax-invalid mutant is invalid/syntax, never selected, excluded from candidates", () => {
    const src = "export function f(a, b) {\n  return g(a*/x/.lastIndex, a-+b);\n}\n";
    const plan = planOf({ files: { "src/a.js": src }, config: big });
    const invalid = plan.mutants.filter((m) => m.status === "invalid");
    expect(triples(invalid).sort()).toEqual(["arithmetic * -> /", "arithmetic - -> +"]);
    for (const m of invalid) {
      expect(m.statusReason).toBe("syntax");
      expect(plan.dispatch).not.toContain(m.id);
    }
    expect(plan.candidates).toBe(plan.dispatch.length);
  });

  it("TC-MUT-058 / TC-CLS-004 inline suppression with a reason ignores every mutant on the covered line", () => {
    const src = [
      "export function f(a, b, c) {",
      "  // wouldfail-ignore-next-line: boundary checked by the caller",
      "",
      "  // an unrelated comment",
      "  if (a > b && c) g();",
    ];
    const js = `${src.join("\n")}\n  return a < c; // wouldfail-ignore: <b>trusted</b>\n}\n`;
    const m = mutantsOf(js, "src/a.js");
    const line5 = m.filter((x) => x.line === 5);
    expect(line5.length).toBeGreaterThanOrEqual(2);
    for (const x of line5) {
      expect(x.status).toBe("ignored");
      expect(x.statusReason).toBe("boundary checked by the caller");
    }
    const line6 = m.filter((x) => x.line === 6);
    expect(line6.every((x) => x.status === "ignored" && x.statusReason === "<b>trusted</b>")).toBe(
      true,
    );
    const long = mutantsOf(
      `export function f(a, b) {\n  return a < b; // wouldfail-ignore: ${"r".repeat(300)}\n}\n`,
      "src/a.js",
    );
    expect(long[0]?.statusReason).toHaveLength(200);
    const block = mutantsOf(
      "export function f(a, b) {\n  /* wouldfail-ignore-next-line: ok */\n  return a < b;\n}\n",
      "src/a.js",
    );
    expect(block.every((x) => x.status === "ignored")).toBe(true);
  });

  it("TC-MUT-059 a reasonless ignore never suppresses (R20)", () => {
    for (const comment of [
      "// wouldfail-ignore-next-line",
      "// wouldfail-ignore-next-line:",
      "// wouldfail-ignore-next-line:   ",
      "// wouldfail-ignore-next-line because",
    ]) {
      const m = mutantsOf(
        `export function f(a, b) {\n  ${comment}\n  return a < b;\n}\n`,
        "src/a.js",
      );
      expect(m.length, comment).toBeGreaterThan(0);
      expect(
        m.every((x) => x.status === "not-run"),
        comment,
      ).toBe(true);
    }
    const trailing = mutantsOf(
      "export function f(a, b) {\n  return a < b; // wouldfail-ignore\n}\n",
      "src/a.js",
    );
    expect(trailing.every((x) => x.status === "not-run")).toBe(true);
  });

  it("TC-MUT-060 config equivalent list: matching mutants are equivalent/config; stale entries listed", () => {
    const src = "export function f(a, b) {\n  return a < b;\n}\n";
    const [boundary] = mutantsOf(src, "src/a.js").filter((m) => m.operator === "boundary");
    const stale = "src/gone.js#boundary#0123abcd";
    const plan = planOf({
      files: { "src/a.js": src },
      config: { ...big, equivalent: [boundary?.fingerprint ?? "", stale] },
    });
    const m = plan.mutants.find((x) => x.fingerprint === boundary?.fingerprint);
    expect([m?.status, m?.statusReason]).toEqual(["equivalent", "config"]);
    expect(plan.dispatch).not.toContain(m?.id);
    expect(plan.staleEquivalents).toEqual([stale]);
  });

  it("TC-MUT-044 ignored and equivalent mutants do not consume the cap", () => {
    const lines = Array.from(
      { length: 10 },
      (_, i) => `  // wouldfail-ignore-next-line: r${i}\n  g${i}(a < b);`,
    );
    const src = `export function f(a, b) {\n${lines.join("\n")}\n  return a > b;\n}\n`;
    const plan = planOf({ files: { "src/a.js": src }, config: { maxMutants: 2 } });
    expect(plan.dispatch).toHaveLength(2);
    expect(plan.mutants.filter((m) => m.status === "ignored").length).toBeGreaterThanOrEqual(10);
  });
});

describe("dedupe (R-QA26)", () => {
  it("TC-MUT-090 identical mutated source keeps the first class in catalogue order", () => {
    const m = mutantsOf("export function f() {\n  return 0;\n}\n", "src/a.ts");
    const kept = m.find((x) => x.operator === "return");
    const dup = m.find((x) => x.operator === "constant");
    expect(kept?.status).toBe("not-run");
    expect(kept?.duplicateOf).toBeNull();
    expect(dup?.duplicateOf).toBe(kept?.id);
    expect([dup?.status, dup?.statusReason]).toEqual(["equivalent", "duplicate"]);
    const plan = planOf({
      files: { "src/a.ts": "export function f() {\n  return 0;\n}\n" },
      config: big,
    });
    expect(plan.dispatch).toEqual([kept?.id]);
    // Controls: different mutated text keeps both.
    const control = mutantsOf(
      "export function f(n: number) {\n  if (n > 0) g();\n  if (n >= 0) h();\n}\n",
      "src/a.ts",
    );
    expect(control.filter((x) => x.duplicateOf !== null)).toEqual([]);
    expect(
      triples(control.filter((x) => x.operator === "boundary" || x.operator === "constant")).sort(),
    ).toEqual(
      ["boundary > -> >=", "boundary >= -> >", "constant 0 -> 1", "constant 0 -> 1"].sort(),
    );
    const ids = m.map((x) => x.id);
    expect(ids).toEqual(ids.map((_, i) => `m${i + 1}`));
  });

  it("parse errors are reported as skipped: parse-error, never mutated", () => {
    const change = changeOf({
      files: {
        "src/bad.ts": "export function (\n",
        "src/ok.ts": "export const f = (a: number) => a > 1;\n",
      },
    });
    expect(change.parseErrors.map((p) => p.path)).toEqual(["src/bad.ts"]);
    expect(change.parseErrors[0]?.message).toMatch(/\(\d+:\d+\)$/);
    expect(change.files.find((f) => f.path === "src/bad.ts")?.reason).toBe("parse error");
    expect(change.plan.mutants.every((m) => m.file === "src/ok.ts")).toBe(true);
  });
});

describe("per-line cap and seed through the planner", () => {
  it("TC-MUT-035 per-line cap 2 keeps the two highest priorities", () => {
    const m = mutantsOf(
      "export function f(a, b, c) {\n  if (a <= b && c === 0) return g(a + 1);\n}\n",
      "src/a.js",
      {
        maxMutantsPerLine: 2,
      },
    );
    const run = m.filter((x) => x.status === "not-run");
    expect(run.map((x) => x.operator)).toEqual(["boundary", "equality"]);
    // Ties within a class are broken by H(seed, fingerprint) (PLAN §3.6.3).
    const tie = mutantsOf(
      "export function f(a, b, c, d) {\n  return a < b && c < d && a < d;\n}\n",
      "src/a.js",
      {
        maxMutantsPerLine: 2,
      },
    ).filter((x) => x.status === "not-run");
    expect(tie.map((x) => x.operator)).toEqual(["boundary", "boundary"]);
  });

  it("TC-MUT-042 the derived seed covers in-scope tests; `seed` overrides", () => {
    // Through the planner: in-scope tests are inputs; `seed` overrides.
    const src = { "src/a.ts": "export const f = (a: number) => a > 1;\n" };
    const seedA = planOf({ files: src, tests: { "test/a.test.ts": "x" } }).seed;
    expect(planOf({ files: src, tests: { "test/a.test.ts": "y" } }).seed).not.toBe(seedA);
    expect(planOf({ files: src, tests: { "test/a.test.ts": "x" } }).seed).toBe(seedA);
    expect(planOf({ files: src, config: { seed: 42 } }).seed).toBe(42);
  });
});

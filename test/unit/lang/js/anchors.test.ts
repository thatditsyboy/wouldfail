// MUT: changed line → anchor mapping (06a TC-MUT-030, 031, 033, 034, TC-DIF-003b; 02 §2.3,
// R4, FR-119) and the likely-equivalent clamp rule (TC-MUT-089, PLAN §3.6.3).
import { describe, expect, it } from "vitest";
import type { MutantRecord } from "../../../../src/core/mutant-types.ts";
import { planOf, triples } from "../../../harness/mutants.ts";

const plan = (src: string, changed: number[], path = "src/a.js") =>
  planOf({
    files: { [path]: src },
    changed: { [path]: changed },
    config: { maxMutants: 1000, maxMutantsPerLine: 8 },
  }).mutants;

const multiline = [
  "export function f(a, b, c, d, x, y) {",
  "  if (a > 0 &&",
  "      b >= c &&",
  "      d < 5) {",
  "    g();",
  "  }",
  "  return x || y;",
  "}",
  "",
].join("\n");

describe("overlap anchors (R4)", () => {
  it("TC-MUT-030 multi-line overlap: Stryker #6357 shape", () => {
    const m = plan(multiline, [3]);
    expect(triples(m).sort()).toEqual(
      [
        "boundary >= -> >",
        "logical && -> ||",
        "logical && -> ||",
        "negate a > 0 && b >= c && d < 5 -> !(a > 0 && b >= c && d < 5)",
      ].sort(),
    );
    const logical = m.filter((x) => x.operator === "logical").sort((p, q) => p.line - q.line);
    // Each mutant's line is the mutated span's start: the first `&&` reports line 2.
    expect(logical.map((x) => x.line)).toEqual([2, 3]);
    expect(logical.map((x) => x.anchor)).toEqual([
      { line: 2, endLine: 3 },
      { line: 2, endLine: 4 },
    ]);
    const negate = m.find((x) => x.operator === "negate");
    expect(negate?.line).toBe(2);
    expect(negate?.lineText.original.split("\n")).toHaveLength(3);
    expect(m.some((x) => x.original.includes("x || y") || x.original === "||")).toBe(false);
  });

  it("TC-MUT-033 a changed operand line brings in the operator on another line", () => {
    const src = "export function f(a, b) {\n  return a &&\n    b;\n}\n";
    expect(triples(plan(src, [3]))).toContain("logical && -> ||");
  });

  it("TC-MUT-034 span fields are the mutated span, anchor fields the anchor", () => {
    const m = plan(multiline, [3]);
    const ge = m.find((x) => x.operator === "boundary") as MutantRecord;
    expect([ge.line, ge.column, ge.endLine, ge.endColumn]).toEqual([3, 9, 3, 11]);
    expect(ge.anchor).toEqual({ line: 3, endLine: 3 });
    const first = m.find((x) => x.operator === "logical" && x.line === 2) as MutantRecord;
    expect([first.line, first.column, first.endColumn]).toEqual([2, 13, 15]);
  });

  it("TC-MUT-031 an edit inside a callback body does not bring in the enclosing call's operators", () => {
    const src = [
      "export function f(arr, k) {",
      "  return arr.length > 0 && arr.map((x) => {",
      "    const y = x * k;",
      "    return y + 1;",
      "  }).length > 1;",
      "}",
      "",
    ].join("\n");
    expect(triples(plan(src, [3]))).toEqual(["arithmetic * -> /"]);
    const line2 = plan(src, [2]);
    expect(triples(line2)).toContain("boundary > -> >=");
    expect(triples(line2)).toContain("logical && -> ||");
    expect(triples(line2)).not.toContain("arithmetic * -> /");
  });

  it("TC-DIF-003b every mutant of a long function overlaps the changed line 20", () => {
    const body = Array.from({ length: 98 }, (_, i) =>
      i === 18 ? "  if (n > 3 && ok) total += n * 2;" : `  total = total + ${i} * k;`,
    );
    const src = [
      "export function f(n, ok, k) {",
      "  let total = 0;",
      ...body.slice(1),
      "  return total;",
      "}",
      "",
    ].join("\n");
    expect(src.split("\n")[19]).toBe("  if (n > 3 && ok) total += n * 2;");
    const m = plan(src, [20]);
    expect(m.length).toBeGreaterThan(0);
    for (const mutant of m) {
      expect(mutant.anchor.line).toBeLessThanOrEqual(20);
      expect(mutant.anchor.endLine).toBeGreaterThanOrEqual(20);
    }
  });
});

describe("clamp rule (PLAN §3.6.3)", () => {
  const boundary = (src: string, path = "src/a.ts") =>
    plan(
      src,
      src.split("\n").map((_, i) => i + 1),
      path,
    ).filter((m) => m.operator === "boundary");

  it("TC-MUT-089 likely-equivalent clamp: must-mark and must-not-mark", () => {
    for (const src of [
      "export function f(x: number, max: number) {\n  if (x > max) return max;\n  return x;\n}\n",
      "export function f(x: number, max: number) {\n  x = x > max ? max : x;\n  return x;\n}\n",
      "export function lo(x: number, min: number) {\n  return x < min ? min : x;\n}\n",
      "export function f(x: number, max: number) {\n  if (max < x) { return max; } else { return x; }\n}\n",
      "export function f(o, max: number) {\n  if (o.x > max) o.x = max;\n  return o;\n}\n",
    ]) {
      const [m] = boundary(src);
      expect(m?.status, src).toBe("equivalent");
      expect(m?.statusReason, src).toBe("pattern:clamp");
    }
    for (const src of [
      "export function f(x: number, max: number) {\n  if (x > max) return max - 1;\n  return x;\n}\n",
      "export function f(x: number, max: number) {\n  if (x > max) throw new RangeError();\n  return x;\n}\n",
      "export function f(x: number, max: number, limit: number) {\n  if (x > max) return limit;\n  return x;\n}\n",
      "export function f(x: number, max: number) {\n  if (x() > max) return max;\n  return x();\n}\n",
    ]) {
      const [m] = boundary(src);
      expect(m?.status, src).toBe("not-run");
      expect(m?.statusReason ?? null, src).toBeNull();
    }
  });

  it("TC-MUT-089 other operators on a clamp line still run", () => {
    const src =
      "export function f(x: number, max: number) {\n  if (x > max) return max;\n  return x;\n}\n";
    const line2 = plan(src, [2, 3], "src/a.ts").filter((m) => m.line === 2);
    expect(
      line2
        .filter((m) => m.status === "not-run")
        .map((m) => m.operator)
        .sort(),
    ).toEqual(["negate", "return"]);
  });
});

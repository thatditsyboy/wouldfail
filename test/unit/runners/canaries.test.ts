/**
 * Canary placement and the transpile-surviving text canary (PLAN §3.6.21, P3-W1 and P3-W2).
 */
import { randomBytes } from "node:crypto";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { parseJs } from "../../../src/lang/js/parse.ts";
import { textCanaryText } from "../../../src/lang/js/text-canary.ts";
import { canaryCount, interleave } from "../../../src/runners/canary-placement.ts";
import type { Canary } from "../../../src/runners/run-canaries.ts";
import type { Run } from "../../../src/runners/run-context.ts";

const SOURCE = [
  "export function fee(qty: number, max: number): number {",
  "  if (qty > max) {",
  "    return max;",
  "  }",
  "  return Math.round(qty * 1.5);",
  "}",
  "",
].join("\n");

describe("text canary (P3-W2)", () => {
  it("mirrors a pure comparison and wraps a plain value read where nothing type-checks", () => {
    const out = textCanaryText(
      "src/fee.ts",
      SOURCE,
      [
        { line: 2, endLine: 2 },
        { line: 3, endLine: 3 },
        { line: 5, endLine: 5 },
      ],
      { wrap: true },
    );
    expect(out?.edited).toBe(3);
    expect(out?.text).toContain("if (max < qty) {");
    expect(out?.text).toContain("return (0, max);");
    expect(out?.text).toContain("Math.round((0, qty) * 1.5)");
    expect(parseJs("src/fee.ts", out?.text ?? "").kind).toBe("ok");
  });

  it("uses no `(0, x)` when a type checker may run (TS under jest): a bound name gets the self-ternary (PE-52)", () => {
    const out = textCanaryText(
      "src/fee.ts",
      SOURCE,
      [
        { line: 2, endLine: 2 },
        { line: 3, endLine: 3 },
      ],
      { wrap: false },
    );
    expect(out?.edited).toBe(2);
    expect(out?.text).toContain("if (max < qty) {");
    expect(out?.text).toContain("return (max === max ? max : max);");
    expect(out?.text).not.toContain("(0, ");
  });

  it("never swaps operands that could have side effects", () => {
    const text = "export const f = (a, g) => g() > a;\n";
    const out = textCanaryText("a.js", text, [{ line: 1, endLine: 1 }], { wrap: false });
    expect(out?.edited).toBe(0);
    expect(out?.text).toBe(text);
  });

  it("survives the esbuild TS transform", () => {
    const out = textCanaryText(
      "src/fee.ts",
      SOURCE,
      [
        { line: 2, endLine: 2 },
        { line: 3, endLine: 3 },
      ],
      { wrap: true },
    );
    const js = transformSync(out?.text ?? "", { loader: "ts" }).code;
    expect(js).toContain("max < qty");
    expect(js).toContain("0, max");
  });
});

describe("canary placement (P3-W1)", () => {
  const run = { random: (n: number) => randomBytes(n) } as unknown as Run;
  const canary = (i: number) => ({ kind: "statement", id: i }) as unknown as Canary;

  it("2 plus 1 per 10 mutants, capped", () => {
    expect(canaryCount(0)).toBe(2);
    expect(canaryCount(9)).toBe(2);
    expect(canaryCount(10)).toBe(3);
    expect(canaryCount(50)).toBe(7);
    expect(canaryCount(1000)).toBe(12);
  });

  it("keeps every mutant in order, interleaves every canary, one in the last quarter", () => {
    for (let trial = 0; trial < 200; trial++) {
      const n = 1 + (trial % 60);
      const items = Array.from({ length: n }, (_, i) => i);
      const canaries = Array.from({ length: canaryCount(n) }, (_, i) => canary(i));
      const slots = interleave(run, items, canaries);
      expect(
        slots.filter((s) => s.kind === "item").map((s) => (s.kind === "item" ? s.item : -1)),
      ).toEqual(items);
      expect(slots.filter((s) => s.kind === "canary")).toHaveLength(canaries.length);
      // The last canary sits after at least three quarters of the mutants.
      let seen = 0;
      let lastCanaryAfter = -1;
      for (const s of slots) {
        if (s.kind === "item") {
          seen++;
        } else {
          lastCanaryAfter = seen;
        }
      }
      expect(lastCanaryAfter).toBeGreaterThanOrEqual(Math.ceil((3 * n) / 4));
    }
  });

  it("one more canary always takes the last slot, besides the random late one", () => {
    for (let trial = 0; trial < 200; trial++) {
      const n = trial % 60;
      const items = Array.from({ length: n }, (_, i) => i);
      const random = Array.from({ length: canaryCount(n) }, (_, i) => canary(i));
      const tail = canary(999);
      const slots = interleave(run, items, random, tail);
      expect(slots.at(-1)).toEqual({ kind: "canary", canary: tail });
      expect(slots.filter((s) => s.kind === "canary")).toHaveLength(random.length + 1);
      // The random late canary is still placed among the mutants, not replaced by the tail.
      const before = slots.slice(0, -1);
      let seen = 0;
      let lastRandomAfter = -1;
      for (const s of before) {
        if (s.kind === "item") {
          seen++;
        } else {
          lastRandomAfter = seen;
        }
      }
      expect(lastRandomAfter).toBeGreaterThanOrEqual(Math.ceil((3 * n) / 4));
    }
  });

  it("positions differ between runs (a per-run CSPRNG, not the seed)", () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    const canaries = Array.from({ length: 6 }, (_, i) => canary(i));
    const shape = () =>
      interleave(run, items, canaries)
        .map((s) => (s.kind === "canary" ? "c" : "."))
        .join("");
    const shapes = new Set(Array.from({ length: 10 }, shape));
    expect(shapes.size).toBeGreaterThan(1);
  });
});

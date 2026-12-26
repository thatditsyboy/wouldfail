// Phase 2 gate review fixes in the planner (plan/reviews/phase-2.md B2, M2; PLAN §3.6.12 P2-W2,
// P2-W5): the SEC-34 line cap counts candidate lines per file, every file without a mutant is
// named with its reason, and forced fingerprints obey the per-line cap.
import { describe, expect, it } from "vitest";
import { sampleLineFirst } from "../../../src/mutate/sample.ts";
import { changeOf } from "../../harness/mutants.ts";

const HOLLOW = [
  "export function price(qty, unit) {",
  "  if (qty > 10) return qty * unit * 0.9;",
  "  return qty * unit;",
  "}",
  "",
].join("\n");

describe("TC-MUT-097 P2-W2 line cap on candidate lines (review B2)", () => {
  it("TC-MUT-039 end to end: comment padding past 3,000 lines cannot starve a file", () => {
    const padding = `${Array.from({ length: 9001 }, (_, i) => `// pad ${i}`).join("\n")}\n`;
    for (let seed = 0; seed < 6; seed++) {
      const change = changeOf({
        files: {
          "src/hollow.js": HOLLOW,
          "src/p1.js": padding,
          "src/p2.js": padding,
          "src/p3.js": padding,
          "src/p4.js": padding,
        },
        config: { seed },
      });
      const hollow = change.files.find((f) => f.path === "src/hollow.js");
      expect(hollow?.mutants).toBeGreaterThan(0);
      expect(change.plan.linesSampled.total).toBe(2);
      // Comment-only files have no changed code: named, and never consuming the line cap.
      expect(change.files.filter((f) => f.path !== "src/hollow.js").map((f) => f.reason)).toEqual([
        "no changed code",
        "no changed code",
        "no changed code",
        "no changed code",
      ]);
    }
  });

  it("TC-MUT-039 / TC-DIF-017: above 3,000 candidate lines every file keeps lines and gets a mutant", () => {
    const big = (k: number) =>
      `export function f${k}(a) {\n${Array.from({ length: 1000 }, (_, i) => `  g(a < ${i});`).join("\n")}\n}\n`;
    const files: Record<string, string> = { "src/hollow.js": HOLLOW };
    for (const k of [1, 2, 3, 4]) {
      files[`src/big${k}.js`] = big(k);
    }
    const change = changeOf({ files, config: { maxMutants: 50, seed: 3 } });
    expect(change.plan.linesSampled.total).toBe(4002);
    for (const file of change.files) {
      expect(file.mutants, file.path).toBeGreaterThan(0);
      expect(file.reason).toBeNull();
    }
  });

  it("every file with zero mutants is named with its reason; cap starvation says not sampled", () => {
    const files = Object.fromEntries(
      [1, 2, 3, 4].map((k) => [`src/f${k}.js`, `export const f${k} = (a) => a > ${k};\n`]),
    );
    const change = changeOf({ files, config: { maxMutants: 2, "operators.constant": false } });
    const reasons = change.files.map((f) => f.reason);
    expect(reasons.filter((r) => r === null)).toHaveLength(2);
    expect(reasons.filter((r) => r === "not sampled")).toHaveLength(2);
    expect(change.plan.notSampled).toHaveLength(2);
  });
});

describe("P2-W5 M2 forced fingerprints", () => {
  const items = Array.from({ length: 7 }, (_, i) => ({
    file: "src/a.ts",
    line: 1,
    priority: i,
    fingerprint: `src/a.ts#boundary#0000000${i}`,
  })).concat(
    [2, 3, 4].map((line) => ({
      file: "src/a.ts",
      line,
      priority: 0,
      fingerprint: `src/a.ts#equality#0000010${line}`,
    })),
  );

  it("TC-MUT-086 forced items obey maxMutantsPerLine and cannot crowd out other lines", () => {
    const out = sampleLineFirst({
      items,
      seed: 1,
      cap: 6,
      perLine: 2,
      forced: new Set(items.filter((i) => i.line === 1).map((i) => i.fingerprint)),
      isValid: () => true,
    });
    const perLine = new Map<number, number>();
    for (const item of out.selected) {
      perLine.set(item.line, (perLine.get(item.line) ?? 0) + 1);
    }
    expect(perLine.get(1)).toBe(2);
    expect([...perLine.keys()].sort()).toEqual([1, 2, 3, 4]);
    // The forced line's first mutant comes first; the other lines get theirs before its second.
    expect(out.selected[0]?.line).toBe(1);
    expect(
      out.selected
        .slice(1, 4)
        .map((i) => i.line)
        .sort(),
    ).toEqual([2, 3, 4]);
  });

  it("at most half the cap is forced ahead of line-first sampling", () => {
    const many = Array.from({ length: 10 }, (_, line) => ({
      file: "src/b.ts",
      line: line + 1,
      priority: 0,
      fingerprint: `src/b.ts#boundary#000000${String(line).padStart(2, "0")}`,
    }));
    const out = sampleLineFirst({
      items: many,
      seed: 2,
      cap: 4,
      perLine: 1,
      forced: new Set(many.map((m) => m.fingerprint)),
      isValid: () => true,
    });
    expect(out.selected).toHaveLength(4);
    const firstTwo = out.selected.slice(0, 2).map((i) => i.fingerprint);
    expect(firstTwo).toEqual([...firstTwo].sort());
  });
});

// The `--dry-run` text and JSON forms, `doctor --mutants` lines, scope names and the SEC-34 line
// cap (TC-DIF-017), exercised on in-memory plans.
import { describe, expect, it } from "vitest";
import { mutantLines } from "../../../src/cli/mutants.ts";
import { MAX_CHANGED_LINES } from "../../../src/mutate/inputs.ts";
import { changeOf, mutantsOf, planOf } from "../../harness/mutants.ts";

describe("dry-run text", () => {
  it("labels every status: would run, likely equivalent, config, ignored, invalid, duplicate", () => {
    const src = [
      "export function f(x: number, max: number, a: number, b: number) {",
      "  const y = x > max ? max : x;",
      "  // wouldfail-ignore-next-line: checked upstream",
      "  g(a < b);",
      "  h(a*/x/.lastIndex);",
      "  return 0;",
      "}",
      "",
    ].join("\n");
    const first = mutantsOf(src, "src/a.ts");
    const negate = first.find((m) => m.operator === "negate")?.fingerprint ?? "";
    const change = changeOf({
      files: { "src/a.ts": src },
      config: {
        maxMutants: 1000,
        maxMutantsPerLine: 8,
        equivalent: [negate, "src/x.ts#boundary#00000000"],
      },
    });
    const text = mutantLines(change).join("\n");
    expect(text).toContain("[would run]");
    expect(text).toContain("[likely equivalent (pattern:clamp)]");
    expect(text).toContain("[equivalent (config)]");
    expect(text).toContain("[ignored: checked upstream]");
    expect(text).toContain("[invalid (syntax)]");
    expect(text).toMatch(/\[duplicate of m\d+\]/);
    expect(text).toContain(
      "stale equivalent fingerprint (matches no mutant): src/x.ts#boundary#00000000",
    );
    expect(text).toContain("(statement removed)");
  });

  it("names files a build cannot mutate and quotes unusual paths", () => {
    const change = changeOf({
      files: {
        "src/b.py": "def f(a):\n    return a > 1\n",
        "src/we ird\t.js": "export const f = (a) => a > 1;\n",
      },
    });
    expect(change.files.find((f) => f.path === "src/b.py")?.reason).toBe(
      "not mutated: no generator for this language in this build",
    );
    const text = mutantLines(change).join("\n");
    expect(text).toContain(
      "src/b.py  no mutants: not mutated: no generator for this language in this build",
    );
    expect(text).toContain('"src/we ird\\t.js"');
  });
});

describe("scope names (TC-MUT-052)", () => {
  it("covers methods, accessors, private and computed keys, assignments and class fields", () => {
    const src = [
      "class K {",
      "  #p(a) { return a > 1; }",
      "  ['c' + 'd'](a) { return a > 2; }",
      "  static 5(a) { return a > 3; }",
      "  h = (a) => a > 4 ? 1 : 0;",
      "  #q = (a) => a > 5 ? 1 : 0;",
      "}",
      "module.exports.run = function (a) { return a > 6; };",
      "const o = { m(a) { return a > 7; },",
      "  'n': (a) => a > 8 ? 1 : 0 };",
      "const C = class { k(a) { return a > 9; } };",
      "",
    ].join("\n");
    const names = Object.fromEntries(
      mutantsOf(src, "src/a.js")
        .filter((m) => m.operator === "boundary")
        .map((m) => [m.line, m.function]),
    );
    expect(names).toEqual({
      2: "K.#p",
      3: "K.<computed>",
      4: "K.5",
      5: "K.h",
      6: "K.#q",
      8: "run",
      9: "m",
      10: "n",
      11: "C.k",
    });
  });
});

describe("SEC-34 changed-line cap", () => {
  it("TC-DIF-017 above 3,000 candidate lines a seeded sample is kept; total counts candidate lines", () => {
    const lines = Array.from({ length: MAX_CHANGED_LINES + 200 }, (_, i) => `  x${i} = a < ${i};`);
    const src = `export function f(a) {\n${lines.join("\n")}\n}\n`;
    const a = planOf({ files: { "src/a.js": src }, config: { seed: 7 } });
    const b = planOf({ files: { "src/a.js": src }, config: { seed: 7 } });
    // P2-W2: only lines with candidates count (the braces have none).
    expect(a.linesSampled.total).toBe(MAX_CHANGED_LINES + 200);
    expect(a.linesSampled.mutated).toBe(50);
    expect(a.sampled).toBe(true);
    expect(a.mutants.map((m) => m.fingerprint)).toEqual(b.mutants.map((m) => m.fingerprint));
  });
});

describe("files not sampled (OQ-03)", () => {
  it("says sampled N of M changed files and names each file that got no mutant", () => {
    const files = Object.fromEntries(
      [1, 2, 3, 4, 5].map((k) => [`src/f${k}.js`, `export const f${k} = (a) => a > ${k};\n`]),
    );
    const change = changeOf({ files, config: { maxMutants: 3, "operators.constant": false } });
    expect(change.plan.filesSampled).toEqual({ sampled: 3, total: 5 });
    expect(change.plan.notSampled).toHaveLength(2);
    const text = mutantLines(change).join("\n");
    expect(text).toContain("sampled 3 of 5 changed files");
    for (const path of change.plan.notSampled) {
      expect(text).toContain(`${path}  no mutants: not sampled`);
    }
    const all = changeOf({ files, config: { maxMutants: 50 } });
    expect(mutantLines(all).join("\n")).not.toContain("changed files");
  });
});

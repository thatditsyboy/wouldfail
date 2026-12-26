// Static reading of JS/TS config files for T08 (02 §2.10, premortem M10, N-PM-24): folded from
// literals, consts, arithmetic, spreads, defineConfig/mergeConfig and require("./x.json"); never
// executed.
import { describe, expect, it } from "vitest";
import { type StaticValue, staticConfig, valueAt } from "../../../../src/lang/js/static-config.ts";

function read(
  text: string,
  json: Record<string, unknown> = {},
  path = "vitest.config.ts",
): StaticValue | null {
  return staticConfig(path, text, { json: (spec) => json[spec] });
}

describe("static config reader", () => {
  it("reads defineConfig objects with the line of each property", () => {
    const value = read(
      'import { defineConfig } from "vitest/config";\nexport default defineConfig({\n  test: {\n    coverage: {\n      thresholds: { lines: 90, branches: 85 },\n    },\n  },\n});\n',
    );
    const lines = valueAt(value, ["test", "coverage", "thresholds", "lines"]);
    expect(lines).toEqual({ kind: "literal", line: 5, value: 90 });
  });

  it("module.exports, consts, arithmetic and spreads (N-PM-24)", () => {
    const value = read(
      "const BASE = 80;\nconst shared = { branches: 70 };\nmodule.exports = {\n  coverageThreshold: { global: { ...shared, lines: BASE - 20 } },\n};\n",
      {},
      "jest.config.js",
    );
    expect(valueAt(value, ["coverageThreshold", "global", "lines"])).toMatchObject({
      kind: "literal",
      value: 60,
      line: 4,
    });
    expect(valueAt(value, ["coverageThreshold", "global", "branches"])).toMatchObject({
      kind: "literal",
      value: 70,
    });
  });

  it("require('./x.json') and JSON imports are followed; unknown calls are opaque", () => {
    const value = read(
      'import extra from "./extra.json";\nmodule.exports = { ...require("./base.json"), other: compute(), extra };\n',
      { "./base.json": { coverageThreshold: { global: { lines: 75 } } }, "./extra.json": { a: 1 } },
      "jest.config.js",
    );
    expect(valueAt(value, ["coverageThreshold", "global", "lines"])).toMatchObject({
      kind: "literal",
      value: 75,
    });
    expect(valueAt(value, ["other"])).toMatchObject({ kind: "opaque" });
    expect(valueAt(value, ["extra", "a"])).toMatchObject({ kind: "literal", value: 1 });
  });

  it("arrays keep regexes and opaque spreads as items", () => {
    const value = read(
      'export default { test: { exclude: [...configDefaults.exclude, "dist/**"], alias: [{ find: /^\\.\\.\\/src\\/billing$/, replacement: "x" }] } };\n',
    );
    const exclude = valueAt(value, ["test", "exclude"]);
    expect(exclude?.kind === "array" ? exclude.items.map((i) => i.kind) : []).toEqual([
      "opaque",
      "literal",
    ]);
    const alias = valueAt(value, ["test", "alias"]);
    expect(alias?.kind === "array" ? valueAt(alias.items[0], ["find"]) : null).toMatchObject({
      kind: "regex",
      pattern: "^\\.\\.\\/src\\/billing$",
    });
  });

  it("mergeConfig merges objects; a function config returns its object", () => {
    const merged = read("export default mergeConfig({ test: { a: 1 } }, { test: { b: 2 } });\n");
    expect(
      [valueAt(merged, ["test", "a"]), valueAt(merged, ["test", "b"])].map((v) => v?.kind),
    ).toEqual(["literal", "literal"]);
    const fn = read("export default defineConfig(() => ({ test: { passWithNoTests: true } }));\n");
    expect(valueAt(fn, ["test", "passWithNoTests"])).toMatchObject({ value: true });
  });

  it("no default export or a parse error", () => {
    expect(read("const x = 1;\n")).toMatchObject({ kind: "opaque" });
    expect(read("export default {")).toBeNull();
  });
});

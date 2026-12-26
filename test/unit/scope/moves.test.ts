/** R-WD8 text helpers: import edges, pairing evidence, dependency packages and manifests. */
import { describe, expect, it } from "vitest";
import {
  bareImports,
  dependencyPackage,
  exportedNames,
  importedPaths,
  manifestDeclares,
  pairsWith,
} from "../../../src/scope/moves.ts";

describe("importedPaths: every import form counts (watchdog)", () => {
  const known = new Set(["src/a.ts", "src/b.js", "src/c/index.ts", "pkg/impl.py", "pkg/sub/x.py"]);
  it("static, re-export, dynamic import() and require()", () => {
    const text = [
      'import { a } from "./a.ts";',
      'export { b } from "./b.js";',
      'const c = await import("./c");',
    ].join("\n");
    expect(importedPaths("src/main.ts", text, "ts", known).sort()).toEqual([
      "src/a.ts",
      "src/b.js",
      "src/c/index.ts",
    ]);
    expect(importedPaths("src/main.js", 'const { a } = require("./a");\n', "js", known)).toEqual([
      "src/a.ts",
    ]);
  });
  it("Python absolute and relative imports", () => {
    expect(importedPaths("pkg/limit.py", "from pkg.impl import f\n", "py", known)).toEqual([
      "pkg/impl.py",
    ]);
    expect(importedPaths("pkg/limit.py", "from .sub import x\n", "py", known)).toEqual([
      "pkg/sub/x.py",
    ]);
    expect(importedPaths("pkg/limit.py", "import pkg.impl\n", "py", known)).toEqual([
      "pkg/impl.py",
    ]);
  });
});

describe("pairsWith (watchdog M4)", () => {
  const origin = (base: string, head: string | null) => ({
    from: "src/pricing.ts",
    language: "ts" as const,
    base,
    head,
  });
  it("a same-named local helper in an unrelated file does not pair", () => {
    const at = {
      path: "test/index.test.ts",
      language: "ts" as const,
      text: "function price() {}\n",
    };
    expect(pairsWith("price", origin("export function price() {}\n", null), at)).toBe(false);
  });
  it("exported in both places pairs, even with the origin deleted", () => {
    const at = {
      path: "test/impl.ts",
      language: "ts" as const,
      text: "export function price() {}\n",
    };
    expect(pairsWith("price", origin("export function price() {}\n", null), at)).toBe(true);
  });
  it("an origin that imports the file or names it pairs (re-export, exec of a data file)", () => {
    const at = { path: "src/impl.ts", language: "ts" as const, text: "function price() {}\n" };
    expect(
      pairsWith("price", origin("function price() {}\n", 'export * from "./impl.ts";\n'), at),
    ).toBe(true);
    const py = { from: "pkg/limit.py", language: "py" as const, base: "def f():\n  pass\n" };
    const rules = { path: "pkg/rules.txt", language: null, text: "def f():\n  pass\n" };
    expect(pairsWith("f", { ...py, head: 'exec(open("rules.txt").read())\n' }, rules)).toBe(true);
    expect(pairsWith("f", { ...py, head: "x = 1\n" }, rules)).toBe(false);
  });
  it("exportedNames reads export lists and CommonJS", () => {
    expect(
      [
        ...exportedNames("export { a, b as c };\nmodule.exports = { d };\nexports.e = 1;\n", "js"),
      ].sort(),
    ).toEqual(["a", "b", "d", "e"]);
    expect(exportedNames("def f():\n  pass\n", "py").size).toBe(0);
  });
});

describe("committed dependencies (TC-SCP-063)", () => {
  it("dependencyPackage names the package and its directory", () => {
    expect(dependencyPackage("node_modules/clamp/index.js")).toEqual({
      name: "clamp",
      dir: "node_modules/clamp",
    });
    expect(dependencyPackage("node_modules/@a/b/lib/x.js")).toEqual({
      name: "@a/b",
      dir: "node_modules/@a/b",
    });
    expect(dependencyPackage(".venv/lib/python3.12/site-packages/clamp.py")?.name).toBe("clamp");
    expect(dependencyPackage("src/a.ts")).toBeNull();
  });
  it("bareImports skips relative paths and builtins", () => {
    const text =
      'import a from "clamp";\nimport b from "@s/p/x";\nimport "node:fs";\nimport "./rel";\n';
    expect([...bareImports(text, "ts")].sort()).toEqual(["@s/p", "clamp"]);
    expect([...bareImports("from clamp.core import x\nimport os\n", "py")].sort()).toEqual([
      "clamp",
      "os",
    ]);
  });
  it("manifestDeclares reads package.json, lockfiles and Python requirements", () => {
    const has = (path: string, text: string, name = "clamp") =>
      manifestDeclares(name, new Map([[path, text]]));
    expect(has("package.json", '{"dependencies":{"clamp":"1"}}')).toBe(true);
    expect(has("package.json", '{"dependencies":{"clamped":"1"}}')).toBe(false);
    expect(has("package-lock.json", '{"packages":{"node_modules/clamp":{}}}')).toBe(true);
    expect(has("yarn.lock", 'clamp@^1.0.0:\n  version "1.0.0"\n')).toBe(true);
    expect(has("requirements.txt", "Clamp_Lib==1.0\n", "clamp-lib")).toBe(true);
    expect(has("requirements.txt", "clamper==1.0\n")).toBe(false);
  });
});

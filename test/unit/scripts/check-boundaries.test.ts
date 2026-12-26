import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkBoundaries, findCycles, moduleOf } from "../../../scripts/check-boundaries.mjs";
import { ROOT } from "../../../scripts/lib/common.mjs";

const dirs: string[] = [];

function srcTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-bound-"));
  dirs.push(dir);
  for (const [path, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), code);
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("moduleOf", () => {
  it("maps paths to 02 §5.2 modules", () => {
    expect(moduleOf("core/errors.ts")).toBe("core");
    expect(moduleOf("core/pipeline.ts")).toBe("core/pipeline");
    expect(moduleOf("lang/js/parse.ts")).toBe("lang/js");
    expect(moduleOf("report/index.ts")).toBe("report");
  });
});

describe("checkBoundaries", () => {
  it("passes on the real src/ tree", () => {
    expect(checkBoundaries(join(ROOT, "src")).problems).toEqual([]);
  });

  it("passes a tree that follows the table", () => {
    const dir = srcTree({
      "core/errors.ts": 'import { join } from "node:path";\nexport const e = join;',
      "config/schema.ts":
        'import { e } from "../core/errors.ts";\nimport { parse } from "smol-toml";\nexport const s = [e, parse];',
      "cli/main.ts": 'import { s } from "../config/schema.ts";\nprocess.exit(s.length);',
      "exec/spawn.ts": 'import { spawn } from "node:child_process";\nexport const run = spawn;',
    });
    expect(checkBoundaries(dir).problems).toEqual([]);
  });

  it("reports each kind of violation", () => {
    const dir = srcTree({
      "core/errors.ts":
        'import { s } from "../config/schema.ts";\nimport x from "picomatch";\nexport const e = [s, x];',
      "config/schema.ts": "export const s = 1;",
      "report/pretty.ts":
        'import { readFileSync } from "node:fs";\nexport const p = () => [readFileSync, process.cwd()];',
      "score/exit.ts": "export const quit = () => process.exit(1);",
      "git/diff.ts":
        'import { execFile } from "node:child_process";\nimport path from "path";\nexport const d = [execFile, path];',
      "scope/classify.ts":
        'import left from "left-pad";\nimport { y } from "./missing.ts";\nexport const c = [left, y];',
    });
    const text = checkBoundaries(dir).problems.join("\n");
    expect(text).toContain('module "core" may not import "config"');
    expect(text).toContain('core may import node builtins only, found "picomatch"');
    expect(text).toContain("report/ must stay pure, it may not import node:fs");
    expect(text).toContain("report/ must stay pure, it may not use process");
    expect(text).toContain("src/score/exit.ts:1: process.exit is only allowed");
    expect(text).toContain("node:child_process is only allowed");
    expect(text).toContain('use the node: protocol for "path"');
    expect(text).toContain('package "left-pad" is not in the bundle allowlist');
    expect(text).toContain('import "./missing.ts" does not resolve');
  });

  it("reports file-level import cycles", () => {
    const dir = srcTree({
      "config/a.ts": 'import { b } from "./b.ts";\nexport const a = b;',
      "config/b.ts": 'import { a } from "./a.ts";\nexport const b = a;',
    });
    expect(checkBoundaries(dir).problems).toEqual([
      "import cycle: src/config/a.ts -> src/config/b.ts -> src/config/a.ts",
    ]);
  });
});

describe("checkBoundaries: phase 0 review bypasses (M3)", () => {
  /** Problems for a one-file tree; the core leaf is there so relative imports resolve. */
  function problemsFor(path: string, code: string): string[] {
    const dir = srcTree({ "core/errors.ts": "export const e = 1;", [path]: code });
    return checkBoundaries(dir).problems;
  }

  it.each([
    ["process.getBuiltinModule", 'process.getBuiltinModule("node:child_process");'],
    ["a bare builtin name", 'process.getBuiltinModule("child_process");'],
    ["globalThis.process", 'globalThis.process.getBuiltinModule("node:child_process");'],
    ["a computed key", 'globalThis["process"]["getBuiltinModule"]("node:child_process");'],
    ["require", 'require("node:child_process");'],
    [
      "createRequire",
      'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("node:child_process");',
    ],
  ])("treats %s as an import of child_process", (_, code) => {
    expect(problemsFor("config/load.ts", code).join("\n")).toContain(
      "node:child_process is only allowed in exec/spawn.ts, git/exec.ts",
    );
  });

  it("applies the module table to require() of a relative path", () => {
    const dir = srcTree({
      "git/diff.ts": "export const d = 1;",
      "config/load.ts": 'export const x = require("../git/diff.ts");',
    });
    expect(checkBoundaries(dir).problems.join("\n")).toContain(
      'module "config" may not import "git"',
    );
  });

  it.each([
    ["a non-literal getBuiltinModule", "process.getBuiltinModule(name);", "needs a literal"],
    ["a non-literal require", "require(name);", "needs a literal"],
    ["a non-literal dynamic import", "await import(name);", "needs a literal specifier"],
    [
      "an interpolated dynamic import",
      ["await import(`../$", "{name}.ts`);"].join(""),
      "needs a literal specifier",
    ],
    [
      "a stored createRequire",
      'import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);',
      "createRequire may only be called directly",
    ],
    ["an aliased require", "const r = require;", "require may only be called directly"],
    [
      "an aliased getBuiltinModule",
      "const g = process.getBuiltinModule;",
      "getBuiltinModule may only be called directly",
    ],
    [
      "a destructured getBuiltinModule",
      "const { getBuiltinModule } = process;",
      "destructuring getBuiltinModule",
    ],
  ])("rejects %s", (_, code, message) => {
    expect(problemsFor("config/load.ts", `const name = "x";\n${code}`).join("\n")).toContain(
      message,
    );
  });

  it("follows a template-literal import without expressions", () => {
    const dir = srcTree({
      "git/diff.ts": "export const d = 1;",
      "config/load.ts": "export const m = import(`../git/diff.ts`);",
    });
    expect(checkBoundaries(dir).problems.join("\n")).toContain(
      'module "config" may not import "git"',
    );
  });

  it.each([
    ["process['exit']", 'process["exit"](1);'],
    ["a destructured exit", "const { exit } = process;\nexit(1);"],
    ["a renamed destructured exit", "const { exit: quit } = globalThis.process;\nquit(1);"],
    ["globalThis.process.exit", "globalThis.process.exit(1);"],
    ["globalThis['process'].exit", 'globalThis["process"].exit(1);'],
  ])("counts %s as process.exit", (_, code) => {
    expect(problemsFor("score/exit.ts", code).join("\n")).toContain(
      "src/score/exit.ts:1: process.exit is only allowed",
    );
  });

  it.each([
    ["globalThis.process", "export const env = globalThis.process.env;"],
    ["globalThis['process']", 'export const env = globalThis["process"].env;'],
    ["a bare process value", "export const p = process;"],
  ])("counts %s as a process reference in report/", (_, code) => {
    expect(problemsFor("report/pretty.ts", code).join("\n")).toContain(
      "report/ must stay pure, it may not use process",
    );
  });

  it.each(["config/evil.mjs", "config/evil.js", "config/evil.cjs", "cli/view.tsx", "cli/view.jsx"])(
    "rejects a non-TypeScript source at src/%s",
    (path) => {
      expect(problemsFor(path, "export const x = 1;")).toEqual([
        `src/${path}: only TypeScript (.ts, .mts, .cts) belongs in src/`,
      ]);
    },
  );

  it("limits Babel and smol-toml to the modules that parse code and config", () => {
    const text = problemsFor(
      "report/view.ts",
      'import { parse } from "@babel/parser";\nimport { parse as toml } from "smol-toml";\nexport const v = [parse, toml];',
    ).join("\n");
    expect(text).toContain("only lang/js, core/pipeline may import @babel/parser at runtime");
    expect(text).toContain("only config may import smol-toml at runtime");
    const typeOnly = problemsFor(
      "mutate/splice.ts",
      'import type { Node } from "@babel/types";\nexport type N = Node;',
    );
    expect(typeOnly).toEqual([]);
  });

  it("does not treat strings, property names or unrelated calls as loads", () => {
    const code = [
      'export const probe = "globalThis.process.getBuiltinModule(\\"node:fs\\")";',
      "export const o = { require: 1, exit: 2 };",
      "export const p = o.require + o.exit;",
      "export const s = [1].map(String);",
    ].join("\n");
    expect(problemsFor("lang/js/probe.ts", code)).toEqual([]);
  });
});

describe("findCycles", () => {
  it("returns nothing for a DAG", () => {
    expect(
      findCycles(
        new Map([
          ["a", ["b"]],
          ["b", ["c"]],
          ["c", []],
        ]),
      ),
    ).toEqual([]);
  });
});

describe("phase 1 review m7: residual process obfuscations", () => {
  it.each([
    [
      "Reflect.get on process",
      'export const f = () => Reflect.get(process, "getBuiltinModule")("node:child_process");',
    ],
    ["aliased process", "const p = process;\nexport const quit = () => p.exit(1);"],
    ["process as an argument", "export const leak = (f: (x: unknown) => void) => f(process);"],
    ["globalThis.process as a value", "const g = globalThis.process;\nexport const x = g;"],
    ["the Function constructor", 'export const p = new Function("return process")();'],
    ["globalThis.Function", 'export const p = globalThis.Function("return 1")();'],
    ["eval", 'export const p = eval("process");'],
  ])("%s is a violation", (_name, code) => {
    const dir = srcTree({ "config/evil.ts": code });
    expect(checkBoundaries(dir).problems.join("\n")).toMatch(
      /process may only be used|code from strings/,
    );
  });

  it("ordinary member use of process stays fine", () => {
    const dir = srcTree({
      "cli/main.ts":
        "export const a = [process.argv, process.env, process.version];\nconst { argv } = process;\nexport const b = argv;",
    });
    expect(checkBoundaries(dir).problems).toEqual([]);
  });
});

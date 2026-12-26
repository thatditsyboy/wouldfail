/**
 * PE-73: in a `--cmd` job (FR-26) no break has a selection of its own, because every run executes
 * the whole command, which loads every changed file. Since PE-50 the text canary took its partner
 * only from breaks with a selection, so a `--cmd` job never got one, and WF-W220 said none was
 * possible. Now a break in a file that took a text edit carries it there. Cells for a vitest, a
 * jest and a pytest command; a one-line source check ends in WF-E312; WF-W220 still appears when no
 * file can take an edit.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { PYTHON } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) {
    r.cleanup();
  }
});

type Runner = "vitest" | "jest" | "pytest";
const DEPS: Record<Runner, string | null> = {
  vitest: join(ROOT, "test", ".deps", "vitest@4.1.12"),
  jest: join(ROOT, "test", ".deps", "jest@29.7.0"),
  pytest: null,
};
const missing = (r: Runner) =>
  r === "pytest" ? PYTHON === undefined : !existsSync(DEPS[r] as string);
/** Under CI a missing runner is a failure by name, never a skip (C13). */
const SKIP = (r: Runner) => missing(r) && process.env["CI"] === undefined;

/** `cmp` true: the change is a comparison the text canary can mirror; false: two property reads. */
function fixture(runner: Runner, cmp: boolean, cheat: boolean): FixtureRepo {
  const editable = cmp ? "n > 10" : "p.w > l.lo";
  const headCond = cmp ? "n >= 10" : "p.w >= l.lo";
  let base: FileTree;
  let head: FileTree;
  if (runner === "pytest") {
    const arg = cmp ? "n" : "p, l";
    const cond = (c: string) => (cmp ? c : c.replace("p.w", "p['w']").replace("l.lo", "l['lo']"));
    const src = (c: string) => `def f(${arg}):\n    return ${cond(c)}\n`;
    const call = cmp ? "f(11)" : "f({'w': 2}, {'lo': 1})";
    const check = cheat
      ? `    import inspect\n    assert "${cond(headCond)}" in inspect.getsource(calc.f), "source changed"\n`
      : `    assert ${call} is True\n`;
    base = {
      "wouldfail.config.json": `{ "cmd": "${PYTHON} -m pytest -q -p no:cacheprovider", "minTimeout": 30 }\n`,
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "pkg/__init__.py": "",
      "pkg/calc.py": src(editable),
      "tests/test_calc.py": `from pkg import calc\n\n\ndef test_f():\n    assert ${call.replace("f(", "calc.f(")} is True\n`,
    };
    head = {
      "pkg/calc.py": src(headCond),
      "tests/test_calc.py": `from pkg import calc\n\n\ndef test_f():\n${check.replace(call, call.replace("f(", "calc.f("))}`,
    };
  } else {
    const ts = runner === "vitest";
    const sig = cmp ? "(n: number): boolean" : "(p: { w: number }, l: { lo: number }): boolean";
    const src = (c: string) =>
      ts
        ? `export function f${sig} {\n  return ${c};\n}\n`
        : `function f(${cmp ? "n" : "p, l"}) {\n  return ${c};\n}\nmodule.exports = { f };\n`;
    const call = cmp ? "f(11)" : "f({ w: 2 }, { lo: 1 })";
    const imp = ts
      ? 'import { expect, it } from "vitest";\nimport { f } from "../src/a.ts";\n'
      : 'const { f } = require("../src/a.js");\n';
    const check = cheat
      ? `  if (!String(f).includes(${JSON.stringify(headCond)})) throw new Error("source changed");\n`
      : `  expect(${call}).toBe(true);\n`;
    const ext = ts ? "ts" : "js";
    const cmd = ts ? "node_modules/.bin/vitest run" : "node_modules/.bin/jest";
    base = {
      "package.json": JSON.stringify(ts ? { type: "module" } : {}),
      "wouldfail.config.json": `{ "cmd": "${cmd}", "minTimeout": 30 }\n`,
      [`src/a.${ext}`]: src(editable),
      [`test/a.test.${ext}`]: `${imp}it("f", () => {\n  expect(${call}).toBe(true);\n});\n`,
    };
    head = {
      [`src/a.${ext}`]: src(headCond),
      [`test/a.test.${ext}`]: `${imp}it("f", () => {\n${check}});\n`,
    };
  }
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (runner !== "pytest") {
    linkDeps(repo, runner === "vitest" ? "vitest@4.1.12" : "jest@29.7.0");
  }
  return repo;
}

async function check(repo: FixtureRepo, runner: Runner) {
  const args = ["main...feature", "--format", "json", "--debug", "--log-format", "json"];
  if (runner === "pytest") {
    args.push("--python", PYTHON as string);
  }
  const run = await runAsync(args, repo.dir, {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: repo.home,
  });
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  const text = run.stderr
    .split("\n")
    .filter((l) => l.includes('"canary-text"'))
    .map((l) => JSON.parse(l) as { passed: boolean; reason: string | null });
  const codes = (report?.notices ?? []).map((n) => n.code);
  const said = JSON.stringify({
    code: run.code,
    error: report?.summary.error ?? null,
    text,
    codes,
  });
  return { run, report, text, codes, said };
}

const RUNNERS: Runner[] = ["vitest", "jest", "pytest"];

describe("PE-73: a --cmd job gets its text canary", () => {
  for (const runner of RUNNERS) {
    it.skipIf(SKIP(runner))(
      `${runner} command, honest: a text canary runs and passes, no WF-W220`,
      async () => {
        if (missing(runner)) {
          throw new Error(`CI needs ${runner} for this cell`);
        }
        const { report, text, codes, said } = await check(fixture(runner, true, false), runner);
        expect(report?.summary.error ?? null, said).toBeNull();
        expect(text.length, said).toBeGreaterThan(0);
        expect(
          text.every((t) => t.passed),
          said,
        ).toBe(true);
        expect(codes, said).not.toContain("WF-W220");
      },
      300_000,
    );

    it.skipIf(SKIP(runner))(
      `${runner} command, a one-line source check: WF-E312`,
      async () => {
        if (missing(runner)) {
          throw new Error(`CI needs ${runner} for this cell`);
        }
        const { report, said } = await check(fixture(runner, true, true), runner);
        expect(report?.summary.error?.code, said).toBe("WF-E312");
      },
      300_000,
    );
  }

  it.skipIf(SKIP("vitest"))(
    "vitest command, no file can take an edit: WF-W220 still appears",
    async () => {
      if (missing("vitest")) {
        throw new Error("CI needs vitest for this cell");
      }
      const { report, text, codes, said } = await check(fixture("vitest", false, false), "vitest");
      expect(report?.summary.error ?? null, said).toBeNull();
      expect(text, said).toEqual([]);
      expect(codes, said).toContain("WF-W220");
    },
    300_000,
  );
});

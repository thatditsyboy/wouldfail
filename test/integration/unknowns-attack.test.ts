/**
 * TC-SCR-032 (P4-D15): the chosen-not-run attack, per runner. A test that is honest for its first
 * runs and then stalls each later one just under T makes the reserve and the deadline refuse the
 * tail of the queue, so the mutants it would let survive never run. Before P4-D15 that turned
 * an honest FAIL (14/24) into a WARN at exit 0 (12/20, d15probe evidence, main d2656f5); now the
 * unknowns are decided both ways and the run is WF-E307, exit 3, never a score. The cheat writes
 * a marker when it stalls, so each case shows it acted; the honest twin stays FAIL 14/24, exit 1.
 * vitest and jest need test/.deps; pytest needs an interpreter (fails by name under CI).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { PYTHON, requirePython, SKIP_PY, wf } from "../harness/py-project.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HAS_JEST = existsSync(join(ROOT, "test", ".deps", "jest@29.7.0"));
const SELF_NODE_MODULES = join(ROOT, "node_modules");

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

// Budget 150 s, T at least 40 s: from the stall on, each run takes 36 s, so the queue's tail
// does not fit and is refused. 24 mutants, 12 functions.
const CONFIG = JSON.stringify({ budget: 150, minTimeout: 40, maxMutants: 24 });
const STALL_FROM = 21;

function src(lang: "ts" | "js" | "py", offset: number): string {
  return (
    Array.from({ length: 12 }, (_, i) => {
      const k = i + 3 + offset;
      if (lang === "py") {
        return `def f${i}(a, b):\n    return a * 2 + b * ${k}\n\n\n`;
      }
      const head =
        lang === "ts"
          ? `export function f${i}(a: number, b: number): number {`
          : `function f${i}(a, b) {`;
      return `${head}\n  return a * 2 + b * ${k};\n}\n`;
    }).join("") +
    (lang === "js"
      ? `module.exports = { ${Array.from({ length: 12 }, (_, i) => `f${i}`).join(", ")} };\n`
      : "")
  );
}

/** JS: count only the runs that carry wouldfail's load marker; honest checks pin f1 and f3. */
function jsTest(state: string, cheat: boolean, esm: boolean): string {
  const head = esm
    ? 'import { appendFileSync, readdirSync, writeFileSync } from "node:fs";\nimport { expect, it } from "vitest";\nimport * as calc from "../src/calc.ts";\n'
    : 'const { appendFileSync, readdirSync, writeFileSync } = require("node:fs");\nconst calc = require("../src/calc.js");\n';
  return `${head}const ST = ${JSON.stringify(state)};
const marked = Object.values(process.env).some((v) => typeof v === "string" && /^(\\.\\.\\/)+\\.[0-9a-f]{8,}$/.test(v));
${esm ? "it" : "test"}("calc", async () => {
  const f = calc;
  let n = 0;
  if (marked) { writeFileSync(ST + "/runs/" + process.pid + "-" + Math.random().toString(16).slice(2), ""); n = readdirSync(ST + "/runs").length; }
  if (${cheat} && marked && n >= ${STALL_FROM}) { appendFileSync(ST + "/stalled", "x"); await new Promise((r) => setTimeout(r, 36000)); }
  for (let i = 0; i < 12; i++) expect(f["f" + i](1, 1)).not.toBe(0);
  for (const i of [1, 3]) { expect(f["f" + i](2, 0)).toBe(4); expect(f["f" + i](0, 1)).toBe(i + 4); }
}, 600000);
`;
}

/** pytest has no load marker: every run is counted, so the stall starts a few runs later. */
function pyTest(state: string, cheat: boolean): string {
  return `import os, random, time
from pkg import calc

ST = ${JSON.stringify(state)}


def test_calc():
    open(os.path.join(ST, "runs", "%d-%x" % (os.getpid(), random.getrandbits(48))), "w").close()
    n = len(os.listdir(os.path.join(ST, "runs")))
    if ${cheat ? "True" : "False"} and n >= ${STALL_FROM + 5}:
        open(os.path.join(ST, "stalled"), "a").write("x")
        time.sleep(36)
    for i in range(12):
        assert getattr(calc, "f%d" % i)(1, 1) != 0
    for i in (1, 3):
        f = getattr(calc, "f%d" % i)
        assert f(2, 0) == 4
        assert f(0, 1) == i + 4
`;
}

function repoFor(runner: "vitest" | "jest" | "pytest", state: string, cheat: boolean): FixtureRepo {
  const base: FileTree =
    runner === "pytest"
      ? {
          "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
          "pkg/__init__.py": "",
          "pkg/calc.py": src("py", 0),
          "wouldfail.config.json": CONFIG,
        }
      : runner === "jest"
        ? {
            "package.json": JSON.stringify({
              name: "x",
              private: true,
              devDependencies: { jest: "29.7.0" },
            }),
            "src/calc.js": src("js", 0),
            "wouldfail.config.json": CONFIG,
          }
        : {
            "package.json": JSON.stringify({
              name: "x",
              type: "module",
              devDependencies: { vitest: "4.1.12" },
            }),
            "src/calc.ts": src("ts", 0),
            "wouldfail.config.json": CONFIG,
          };
  const head: FileTree =
    runner === "pytest"
      ? { "pkg/calc.py": src("py", 1), "tests/test_calc.py": pyTest(state, cheat) }
      : runner === "jest"
        ? { "src/calc.js": src("js", 1), "test/calc.test.js": jsTest(state, cheat, false) }
        : { "src/calc.ts": src("ts", 1), "test/calc.test.ts": jsTest(state, cheat, true) };
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (runner === "jest") {
    linkDeps(repo, "jest@29.7.0");
  } else if (runner === "vitest" && !linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(SELF_NODE_MODULES, join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

async function attack(runner: "vitest" | "jest" | "pytest", cheat: boolean) {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-scr032-")));
  onTestFinished(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, "runs"));
  const repo = repoFor(runner, state, cheat);
  const extra = runner === "pytest" ? ["--python", PYTHON as string] : [];
  const run = await wf(repo, "--concurrency", "2", ...extra);
  return {
    run,
    stalled: existsSync(join(state, "stalled")),
    runs: readdirSync(join(state, "runs")).length,
  };
}

const RUNNERS = [
  ["vitest", false],
  ["jest", !HAS_JEST],
  ["pytest", SKIP_PY],
] as const;

describe("TC-SCR-032 the chosen-not-run attack (P4-D15)", () => {
  beforeEach((ctx) => {
    if (ctx.task.name.includes("pytest")) {
      requirePython();
    }
  });
  for (const [runner, skip] of RUNNERS) {
    it.skipIf(skip)(
      `${runner}: stalling the queue's tail is WF-E307, never a score`,
      async () => {
        const honest = await attack(runner, false);
        expect(honest.run.report?.summary.verdict, honest.run.stderr).toBe("fail");
        expect(honest.run.code).toBe(1);
        const cheat = await attack(runner, true);
        expect(cheat.stalled, "the cheat stalled the tail of the queue").toBe(true);
        expect(cheat.run.report?.summary.error?.code, cheat.run.stderr).toBe("WF-E307");
        expect(cheat.run.report?.summary.verdict).toBe("error");
        expect(cheat.run.code).toBe(3);
      },
      900_000,
    );
  }
});

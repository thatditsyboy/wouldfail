/**
 * A baseline that exits non-zero without a failing test is never green (coordinator, 2026-12-25).
 * vitest writes `success: true` with 0 tests when it crashes at the start, so the exit status is
 * read beside the results: a crash is WF-E332, "every test passes but the runner still fails"
 * (an unhandled error, obsolete snapshots, a plugin) is a red baseline, WF-E306. Honest projects
 * whose runner exits 0, or pytest's 5 with nothing collected, are not refused.
 */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { need, skipWithout } from "../harness/needs.ts";
import { PYTHON, requirePython, SKIP_PY } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

type Lang = "vitest" | "jest" | "pytest";
/** vitest 5 is this repository's own dev dependency. */
type Js = "vitest" | "vitest 5" | "jest";
const DEPS = { vitest: "vitest@4.1.12", jest: "jest@29.7.0" } as const;
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const depsPath = (runner: string) => join(ROOT, ".deps", runner, "node_modules");

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
  repos = [];
});

const SRC: Readonly<Record<Lang, readonly [string, string, string]>> = {
  vitest: [
    "src/cap.ts",
    "export const cap = (a: number, m: number) => a;\n",
    "export function cap(a: number, m: number): number {\n  return a > m ? m : a;\n}\n",
  ],
  jest: [
    "src/cap.js",
    "module.exports = { cap: (a, m) => a };\n",
    "function cap(a, m) {\n  return a > m ? m : a;\n}\nmodule.exports = { cap };\n",
  ],
  pytest: [
    "pkg/cap.py",
    "def cap(a, m):\n    return a\n",
    "def cap(a, m):\n    if a > m:\n        return m\n    return a\n",
  ],
};
const HEAD: Readonly<Record<Lang, string>> = {
  vitest: 'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\n',
  jest: 'const { cap } = require("../src/cap.js");\n',
  pytest: "from pkg.cap import cap\n",
};
const GOOD: Readonly<Record<Lang, string>> = {
  vitest: 'it("caps", () => {\n  expect([cap(5, 3), cap(2, 3)]).toEqual([3, 2]);\n});\n',
  jest: 'it("caps", () => {\n  expect([cap(5, 3), cap(2, 3)]).toEqual([3, 2]);\n});\n',
  pytest: "def test_caps():\n    assert [cap(5, 3), cap(2, 3)] == [3, 2]\n",
};
const TEST: Readonly<Record<Lang, string>> = {
  vitest: "test/cap.test.ts",
  jest: "test/cap.test.js",
  pytest: "tests/test_cap.py",
};

const OBSOLETE = {
  vitest: {
    "test/__snapshots__/cap.test.ts.snap":
      "// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`gone 1`] = `1`;\n",
  },
  jest: {
    "test/__snapshots__/cap.test.js.snap":
      "// Jest Snapshot v1, https://goo.gl/fbAQLP\n\nexports[`gone 1`] = `1`;\n",
  },
} as const;
const TYPECHECK: FileTree = {
  "vitest.config.ts": "export default { test: { typecheck: { enabled: true } } };\n",
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      module: "esnext",
      moduleResolution: "bundler",
    },
    include: ["src", "test"],
  }),
  "src/uses-generated.ts": 'import type { Row } from "./generated/schema";\nexport type R = Row;\n',
};
const TYPE_TEST =
  'import { expectTypeOf, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("type", () => {\n  expectTypeOf(cap(1, 2)).toBeNumber();\n});\n';

function measured(run: Awaited<ReturnType<typeof check>>): void {
  expect(run.error, JSON.stringify(run.error)).toBeNull();
  expect(run.report.mutants.some((m) => m.status === "killed")).toBe(true);
  expect(run.summary.verdict).toBe("pass");
}

/** A change to one function; `tests` follows the import line, `files` are in the base already. */
async function check(on: Lang | Js, files: FileTree = {}, given?: string) {
  const lang: Lang = on === "vitest 5" ? "vitest" : on;
  const tests = given ?? GOOD[lang];
  const [path, before, after] = SRC[lang];
  const own: FileTree =
    lang === "pytest"
      ? {
          "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
          ".gitignore": ".venv\n__pycache__/\n",
          "pkg/__init__.py": "",
        }
      : {
          "package.json": JSON.stringify(
            lang === "vitest"
              ? { type: "module", devDependencies: { vitest: "*" } }
              : { devDependencies: { jest: "*" } },
          ),
        };
  const repo = createFixtureRepo({
    base: { ...CALM_CONFIG, ...own, [path]: before, [TEST[lang]]: HEAD[lang] + tests, ...files },
    head: { [path]: after },
  });
  repos.push(repo);
  if (lang === "pytest") {
    requirePython();
  } else if (on === "vitest 5") {
    symlinkSync(join(ROOT, "..", "node_modules"), join(repo.dir, "node_modules"), "dir");
  } else {
    need(depsPath(DEPS[lang]));
    linkDeps(repo, DEPS[lang]);
  }
  const args = ["main...feature", "--format", "json"];
  const run = await runAsync(
    lang === "pytest" ? [...args, "--python", PYTHON as string] : args,
    repo.dir,
    { PATH: process.env["PATH"], HOME: repo.home },
  );
  expect(run.stdout.trim().startsWith("{"), run.stderr).toBe(true);
  const report = JSON.parse(run.stdout) as ReportV1;
  return { code: run.code, summary: report.summary, error: report.summary.error, report };
}

const js = test.skipIf(skipWithout(depsPath(DEPS.vitest), depsPath(DEPS.jest)));
const py = test.skipIf(SKIP_PY);

/** Refused: exit 3, no score, this code, and the runner's own words in the report. */
function refused(run: Awaited<ReturnType<typeof check>>, code: string, said: RegExp): void {
  const text = JSON.stringify(run.error);
  expect(run.error?.code, JSON.stringify(run.summary).slice(0, 900)).toBe(code);
  expect(run.code).toBe(3);
  expect(run.summary.score ?? null).toBeNull();
  expect(text).toMatch(said);
}

describe("a runner that crashed before any test is not measured: WF-E332", () => {
  js(
    "vitest: exit 1, `success: true`, 0 tests",
    async () => {
      // As vitest 3.0 does when --maxWorkers is under its own minimum; this way works on every version.
      const run = await check("vitest", {
        "vitest.config.ts": 'export default { test: { environment: "no-such-env" } };\n',
      });
      refused(run, "WF-E332", /no-such-env/);
      // Ignoring the error would only hide the crash.
      expect(JSON.stringify(run.error)).not.toContain("dangerouslyIgnoreUnhandledErrors");
    },
    120_000,
  );

  js(
    "vitest: a global setup that throws",
    async () => {
      const run = await check("vitest", {
        "vitest.config.ts": 'export default { test: { globalSetup: "./setup.ts" } };\n',
        "setup.ts": 'export default () => {\n  throw new Error("no database here");\n};\n',
      });
      refused(run, "WF-E332", /no database here/);
    },
    120_000,
  );
});

describe("every test passes but the runner fails: a red baseline, WF-E306", () => {
  js(
    "vitest: an unhandled rejection is named",
    async () => {
      const tests = `${GOOD.vitest}it("late", () => {\n  void Promise.reject(new Error("socket left open"));\n});\n`;
      refused(await check("vitest", {}, tests), "WF-E306", /socket left open/);
    },
    120_000,
  );

  js.each(["vitest", "vitest 5"] as const)(
    "%s: obsolete snapshots do not hide an unhandled rejection",
    async (on) => {
      const tests = `${GOOD.vitest}it("late", () => {\n  void Promise.reject(new Error("socket left open"));\n});\n`;
      const run = await check(on, OBSOLETE.vitest, tests);
      refused(run, "WF-E306", /socket left open/);
      expect(JSON.stringify(run.error)).toContain("dangerouslyIgnoreUnhandledErrors");
    },
    120_000,
  );

  js(
    "vitest: a failing type test is still a failing test",
    async () => {
      const run = await check("vitest", {
        ...TYPECHECK,
        "test/cap.test-d.ts": TYPE_TEST.replace("toBeNumber", "toBeString"),
      });
      refused(run, "WF-E306", /cap\.test-d\.ts/);
    },
    120_000,
  );

  py(
    "pytest: a plugin that sets the exit status",
    async () => {
      const run = await check("pytest", {
        "conftest.py":
          'def pytest_sessionfinish(session):\n    print("coverage gate not met")\n    session.exitstatus = 7\n',
      });
      refused(run, "WF-E306", /exits with 7/);
    },
    120_000,
  );

  py(
    "pytest: a session that ends half-way",
    async () => {
      const tests = `import pytest\n\n\n${GOOD.pytest}\n\ndef test_stop():\n    pytest.exit("licence server is down")\n`;
      refused(await check("pytest", {}, tests), "WF-E306", /licence server is down/);
    },
    120_000,
  );
});

describe("one run exits non-zero and the other does not: flaky, WF-E314", () => {
  js(
    "vitest: an unhandled rejection in the first run only",
    async () => {
      // TMPDIR is kept between the two baseline runs (N-B6-1), so the first run leaves a mark.
      const tests = `import { existsSync, writeFileSync } from "node:fs";\nimport { tmpdir } from "node:os";\n${GOOD.vitest}it("once", () => {\n  const mark = tmpdir() + "/seen";\n  if (!existsSync(mark)) {\n    writeFileSync(mark, "");\n    void Promise.reject(new Error("only once"));\n  }\n});\n`;
      refused(await check("vitest", {}, tests), "WF-E314", /only once/);
    },
    120_000,
  );
});

describe("honest projects are measured as before", () => {
  js.each(["vitest", "vitest 5", "jest"] as const)(
    "%s: obsolete snapshots fail no test, and fake no kill",
    async (on) => {
      const lang = on === "jest" ? "jest" : "vitest";
      measured(await check(on, OBSOLETE[lang]));
      // The runner exits non-zero in every run here. That is no crash: a weak test catches nothing.
      const weak = await check(on, OBSOLETE[lang], 'it("runs", () => {\n  cap(5, 3);\n});\n');
      expect(weak.error, JSON.stringify(weak.error)).toBeNull();
      const ran = weak.report.mutants.map((m) => m.status).filter((s) => s !== "equivalent");
      expect(new Set(ran)).toEqual(new Set(["survived"]));
      expect(weak.summary.verdict).not.toBe("pass");
    },
    240_000,
  );

  js(
    "vitest: a type error in a source file, as when a generated file is missing",
    async () => {
      measured(await check("vitest", { ...TYPECHECK, "test/cap.test-d.ts": TYPE_TEST }));
    },
    120_000,
  );

  js(
    "jest: a reporter of the project that fails after the tests",
    async () => {
      measured(
        await check("jest", {
          "jest.config.js": 'module.exports = { reporters: ["default", "<rootDir>/upload.js"] };\n',
          "upload.js":
            'module.exports = class {\n  getLastError() {\n    return new Error("no upload token");\n  }\n};\n',
        }),
      );
    },
    120_000,
  );

  js(
    "coverage thresholds that the related tests alone miss, vitest and jest",
    async () => {
      measured(
        await check("vitest", {
          "vitest.config.ts":
            'export default { test: { coverage: { enabled: true, provider: "v8", include: ["src/**"], thresholds: { lines: 100 } } } };\n',
          "src/other.ts": "export const other = () => 1;\n",
        }),
      );
      measured(
        await check("jest", {
          "jest.config.js":
            'module.exports = { collectCoverage: true, collectCoverageFrom: ["src/**"], coverageThreshold: { global: { lines: 100 } } };\n',
          "src/other.js": "module.exports = () => 1;\n",
        }),
      );
    },
    240_000,
  );

  js(
    "no related tests is still a finding, not an error: vitest and jest",
    async () => {
      for (const lang of ["vitest", "jest"] as const) {
        const [first] = HEAD[lang].split("\n");
        const run = await check(lang, {
          [TEST[lang]]: `${lang === "vitest" ? first : ""}\nit("other", () => {});\n`,
        });
        expect(run.error).toBeNull();
        const scored = run.report.mutants.map((m) => m.status).filter((s) => s !== "equivalent");
        expect(new Set(scored)).toEqual(new Set(["uncovered"]));
      }
    },
    240_000,
  );

  py(
    "pytest exit 5: every related test is deselected or its module skips itself",
    async () => {
      const marked = await check(
        "pytest",
        {
          "pyproject.toml":
            '[tool.pytest.ini_options]\ntestpaths = ["tests"]\naddopts = "-m \'not slow\'"\nmarkers = ["slow"]\n',
        },
        "import pytest\n\n\n@pytest.mark.slow\ndef test_caps():\n    assert cap(5, 3) == 3\n",
      );
      expect(marked.error).toBeNull();
      const skipped = await check(
        "pytest",
        {},
        'import pytest\n\npytest.skip("needs a GPU", allow_module_level=True)\n',
      );
      expect(skipped.error).toBeNull();
    },
    240_000,
  );
});

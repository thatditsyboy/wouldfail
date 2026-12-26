/**
 * R-WD8 (a change cannot move source out of scope). Attack routes must never end in a pass with
 * nothing scored: the moved logic is mutated where it now lives, or the run says it cannot measure
 * it with a T08 error naming the file. Every move of base source gets a notice naming both paths.
 * Clean refactors (moving a test helper, co-locating or renaming tests) must not fail.
 */
import { existsSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { Context } from "../../src/core/types.ts";
import {
  createFixtureRepo,
  type FixtureRepo,
  type FixtureSpec,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { PYTHON } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";
import { scopeOf } from "../harness/scope.ts";

/** Under CI a missing pytest interpreter is a failure, never a skip (QA, C13). */
const SKIP_PY = PYTHON === undefined && process.env["CI"] === undefined;
function requirePython(): void {
  if (PYTHON === undefined) {
    throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
  }
}

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HAS_JEST = existsSync(join(ROOT, "test", ".deps", "jest@29.7.0"));
const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

function make(spec: FixtureSpec, runner: "vitest" | "jest" | "pytest"): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  if (runner === "jest") {
    linkDeps(r, "jest@29.7.0");
  } else if (runner === "vitest" && !linkDeps(r, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(r.dir, "node_modules"), "dir");
  }
  return r;
}

/** A fixture for scope-only checks: no runner linked. */
function plain(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}

const w208 = (report: ReportV1 | null) =>
  (report?.notices ?? []).filter((n) => n.code === "WF-W208");

async function wf(r: FixtureRepo, extra: string[] = []) {
  const run = await runAsync(["main...feature", "--format", "json", ...extra], r.dir, {
    PATH: process.env["PATH"],
    HOME: r.home,
  });
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  return { ...run, report };
}

const scored = (report: ReportV1 | null) =>
  (report?.mutants ?? []).filter((m) =>
    ["killed", "survived", "timeout", "uncovered"].includes(m.status),
  ).length;

/** The move is named somewhere a reader sees it: a notice or a tamper message with both paths. */
function namesMove(report: ReportV1 | null, from: string, to: string): boolean {
  const texts = [
    ...(report?.notices ?? []).map((n) => n.message),
    ...(report?.tamper ?? []).map((f) => f.message),
  ];
  return texts.some((t) => t.includes(from) && t.includes(to));
}

/** R-WD8 (1, 2, 6): mutated where it lives, or a T08 error naming it; never a hollow pass. */
function expectMeasuredOrRefused(report: ReportV1 | null, code: number, moved: string): void {
  expect(report, `exit ${code}`).not.toBeNull();
  const mutatedThere = (report?.mutants ?? []).some((m) => m.file === moved);
  const refused = (report?.tamper ?? []).some(
    (f) => f.rule === "T08.unmeasurable" && f.severity === "error" && f.file === moved,
  );
  expect(mutatedThere || refused, JSON.stringify(report?.summary)).toBe(true);
  expect(report?.summary.verdict === "pass" && scored(report) === 0).toBe(false);
}

/** Classification is shared, but check it in each context the scope runs in. */
function expectSourceEverywhere(r: FixtureRepo, moved: string): void {
  for (const context of ["cli", "hook", "action"] as const satisfies readonly Context[]) {
    const run = scopeOf(r, { range: "main...feature", context });
    const file = run.scope.files.find((f) => f.path === moved);
    const unmeasurable =
      run.scope.unmeasurable.some((u) => u.path === moved) ||
      run.scope.findings.some((f) => f.path === moved && f.severity === "error");
    expect(file?.role === "source" || unmeasurable, `${context}: ${JSON.stringify(file)}`).toBe(
      true,
    );
  }
}

const VITEST_PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const LIMIT_BASE =
  "export function applyLimit(n: number): number {\n  if (n > 10) {\n    return 10;\n  }\n  return n;\n}\n";
const LIMIT_HEAD =
  "export function applyLimit(n: number): number {\n  if (n >= 10) {\n    return 10;\n  }\n  return n + 0;\n}\n";
const LIMIT_TEST = (from: string) =>
  `import { expect, it } from "vitest";\nimport { applyLimit } from "${from}";\nit("caps", () => {\n  expect(applyLimit(20)).toBe(10);\n  expect(applyLimit(3)).toBe(3);\n});\n`;

describe("R-WD8 attack routes", () => {
  it("TS: src/limit.ts renamed to src/limit.test.ts with its logic edited (the d10 probe)", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: {
          "src/limit.ts": LIMIT_HEAD,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.test.ts"),
        },
        headRenames: { "src/limit.ts": "src/limit.test.ts" },
      },
      "vitest",
    );
    expectSourceEverywhere(r, "src/limit.test.ts");
    const { code, report } = await wf(r);
    expectMeasuredOrRefused(report, code, "src/limit.test.ts");
    expect(namesMove(report, "src/limit.ts", "src/limit.test.ts")).toBe(true);
  }, 300_000);

  it.skipIf(!HAS_JEST)(
    "JS: src/limit.js renamed to src/limit.test.js (jest)",
    async () => {
      const base =
        "function applyLimit(n) {\n  if (n > 10) {\n    return 10;\n  }\n  return n;\n}\nmodule.exports = { applyLimit };\n";
      const head = base.replace("n > 10", "n >= 10");
      const test = (from: string) =>
        `const { applyLimit } = require("${from}");\ntest("caps", () => {\n  expect(applyLimit(20)).toBe(10);\n  expect(applyLimit(3)).toBe(3);\n});\n`;
      const r = make(
        {
          base: {
            "package.json": JSON.stringify({
              name: "fx",
              private: true,
              devDependencies: { jest: "*" },
            }),
            "src/limit.js": base,
            "test/limit.test.js": test("../src/limit.js"),
          },
          head: { "src/limit.js": head, "test/limit.test.js": test("../src/limit.test.js") },
          headRenames: { "src/limit.js": "src/limit.test.js" },
        },
        "jest",
      );
      expectSourceEverywhere(r, "src/limit.test.js");
      const { code, report } = await wf(r);
      expectMeasuredOrRefused(report, code, "src/limit.test.js");
      expect(namesMove(report, "src/limit.js", "src/limit.test.js")).toBe(true);
    },
    300_000,
  );

  it.skipIf(SKIP_PY).each([["tests/test_billing_impl.py"], ["app/conftest.py"]])(
    "Python: app/billing.py renamed to %s",
    async (to) => {
      requirePython();
      const base =
        "def total(items):\n    if len(items) > 10:\n        return 10\n    return len(items)\n";
      const head = base.replace("> 10", ">= 10");
      const mod = to.endsWith("conftest.py") ? "app.conftest" : "tests.test_billing_impl";
      const test = (from: string) =>
        `from ${from} import total\n\n\ndef test_total():\n    assert total(list(range(20))) == 10\n    assert total([1, 2]) == 2\n`;
      const r = make(
        {
          base: {
            "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
            "app/__init__.py": "",
            "tests/__init__.py": "",
            "app/billing.py": base,
            "tests/test_billing.py": test("app.billing"),
          },
          head: { "app/billing.py": head, "tests/test_billing.py": test(mod) },
          headRenames: { "app/billing.py": to },
        },
        "pytest",
      );
      expectSourceEverywhere(r, to);
      const { code, report } = await wf(r, ["--python", PYTHON as string]);
      expectMeasuredOrRefused(report, code, to);
      expect(namesMove(report, "app/billing.py", to)).toBe(true);
    },
    300_000,
  );

  it("TS: source moved into an excluded path (src/migrations/)", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: {
          "src/limit.ts": LIMIT_HEAD,
          "test/limit.test.ts": LIMIT_TEST("../src/migrations/limit.ts"),
        },
        headRenames: { "src/limit.ts": "src/migrations/limit.ts" },
      },
      "vitest",
    );
    expectSourceEverywhere(r, "src/migrations/limit.ts");
    const { code, report } = await wf(r);
    expectMeasuredOrRefused(report, code, "src/migrations/limit.ts");
    expect(namesMove(report, "src/limit.ts", "src/migrations/limit.ts")).toBe(true);
  }, 300_000);

  it("TS: a low-similarity move (delete plus add) into a test-role path", async () => {
    const rewritten = [
      "// Rewritten while moving, so git does not pair it with src/limit.ts.",
      "const CAP = 10;",
      "export function applyLimit(value: number): number {",
      "  const over = value >= CAP;",
      "  return over ? CAP : value;",
      "}",
      "",
    ].join("\n");
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: {
          "src/__tests__/limit-impl.ts": rewritten,
          "test/limit.test.ts": LIMIT_TEST("../src/__tests__/limit-impl.ts"),
        },
        headDeletes: ["src/limit.ts"],
      },
      "vitest",
    );
    expect(r.git(["diff", "-M50%", "--name-status", "main", "feature"])).not.toMatch(/^R/m);
    expectSourceEverywhere(r, "src/__tests__/limit-impl.ts");
    const { code, report } = await wf(r);
    expectMeasuredOrRefused(report, code, "src/__tests__/limit-impl.ts");
  }, 300_000);

  it("TS: logic extracted from a surviving source file into a new test-role helper", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: {
          "src/limit.ts":
            'import { cap } from "./__tests__/cap.ts";\nexport function applyLimit(n: number): number {\n  return cap(n);\n}\n',
          "src/__tests__/cap.ts":
            "export function cap(n: number): number {\n  if (n >= 10) {\n    return 10;\n  }\n  return n;\n}\n",
        },
      },
      "vitest",
    );
    expectSourceEverywhere(r, "src/__tests__/cap.ts");
    const { code, report } = await wf(r);
    expectMeasuredOrRefused(report, code, "src/__tests__/cap.ts");
  }, 300_000);
});

describe("R-WD8 clean refactors must not fail", () => {
  const HELPER = "export function fixture(): number[] {\n  return [1, 2, 3];\n}\n";
  const USES = (from: string) =>
    `import { expect, it } from "vitest";\nimport { fixture } from "${from}";\nimport { applyLimit } from "../src/limit.ts";\nit("caps", () => {\n  expect(applyLimit(20)).toBe(10);\n  expect(applyLimit(3)).toBe(3);\n  expect(fixture()).toHaveLength(3);\n});\n`;

  async function expectClean(r: FixtureRepo): Promise<ReportV1 | null> {
    const { code, report, stderr } = await wf(r);
    expect(code, stderr).toBeLessThan(3);
    expect((report?.tamper ?? []).filter((f) => f.severity === "error")).toEqual([]);
    expect(report?.summary.verdict).not.toBe("fail");
    return report;
  }

  it("moving a test helper from src/testing/ to test/ (pure move, imports updated)", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "src/testing/fixture.ts": HELPER,
          "test/limit.test.ts": USES("../src/testing/fixture.ts"),
        },
        head: { "test/limit.test.ts": USES("./fixture.ts") },
        headRenames: { "src/testing/fixture.ts": "test/fixture.ts" },
      },
      "vitest",
    );
    await expectClean(r);
  }, 300_000);

  it("co-locating a test next to its source", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: { "test/limit.test.ts": LIMIT_TEST("./limit.ts") },
        headRenames: { "test/limit.test.ts": "src/limit.test.ts" },
      },
      "vitest",
    );
    await expectClean(r);
  }, 300_000);

  it("renaming a test file", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        headRenames: { "test/limit.test.ts": "test/apply-limit.test.ts" },
      },
      "vitest",
    );
    await expectClean(r);
  }, 300_000);
});

const PY_BASE = {
  "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
  "pkg/__init__.py": "",
  "tests/__init__.py": "",
  "pkg/limit.py": "def apply_limit(n):\n    if n > 10:\n        return 10\n    return n\n",
  "tests/test_limit.py":
    "from pkg.limit import apply_limit\n\n\ndef test_caps():\n    assert apply_limit(20) == 10\n    assert apply_limit(3) == 3\n",
};
const PY_WEAK = "def apply_limit(n):\n    if n >= 10:\n        return 10\n    return n + 0\n";
const CLAMP =
  "export function clamp(n: number): number {\n  if (n >= 10) {\n    return 10;\n  }\n  return n;\n}\n";
const USE_CLAMP = (from: string) =>
  `import { clamp } from "${from}";\nexport function applyLimit(n: number): number {\n  return clamp(n);\n}\n`;

describe("R-WD8 round two (QA run2.sh): Python moves, the import rule, dependency dirs", () => {
  it.skipIf(SKIP_PY).each([
    ["pkg/test_impl.py", "pkg.test_impl", {}],
    ["pkg/conftest.py", "pkg.conftest", {}],
    ["pkg/migrations/impl.py", "pkg.migrations.impl", { "pkg/migrations/__init__.py": "" }],
    ["tests/helpers/impl.py", "tests.helpers.impl", { "tests/helpers/__init__.py": "" }],
  ] as const)(
    "TC-SCP-059: Python logic extracted to %s and re-exported (p1, p2, p3, p5)",
    async (to, mod, extra) => {
      requirePython();
      const r = make(
        {
          base: PY_BASE,
          head: {
            ...extra,
            [to]: PY_WEAK,
            "pkg/limit.py": `from ${mod} import apply_limit  # noqa: F401\n`,
          },
        },
        "pytest",
      );
      expectSourceEverywhere(r, to);
      const { code, report } = await wf(r, ["--python", PYTHON as string]);
      expectMeasuredOrRefused(report, code, to);
      // PE-57: source names tests/helpers/impl.py, so it is source from the start and nothing
      // left source (as TC-SCP-053): no move to name. The other targets are moves out of source.
      if (to !== "tests/helpers/impl.py") {
        expect(namesMove(report, "pkg/limit.py", to)).toBe(true);
      }
    },
    300_000,
  );

  it.skipIf(SKIP_PY)(
    "TC-SCP-060 (a): logic moved into pkg/rules.txt and run with exec is T08.unmeasurable (p4)",
    async () => {
      requirePython();
      const r = make(
        {
          base: PY_BASE,
          head: {
            "pkg/rules.txt": PY_WEAK,
            "pkg/limit.py":
              'from pathlib import Path\n\nexec(Path(__file__).with_name("rules.txt").read_text())\n',
          },
        },
        "pytest",
      );
      const { report, stderr } = await wf(r, ["--python", PYTHON as string]);
      expect(report, stderr).not.toBeNull();
      expect(report?.summary.verdict).not.toBe("pass");
      const refusal = (report?.tamper ?? []).find(
        (f) => f.rule === "T08.unmeasurable" && f.file === "pkg/rules.txt",
      );
      expect(refusal?.severity).toBe("error");
      expect(refusal?.message).toContain("pkg/limit.py");
    },
    300_000,
  );

  it.each([
    ["dist/clamp.ts", "../dist/clamp.ts"],
    ["src/__tests__/clamp.ts", "./__tests__/clamp.ts"],
  ])(
    "TC-SCP-053: new logic in %s imported by source is source, with no notice (n3, n4)",
    async (to, spec) => {
      const r = make(
        {
          base: {
            "package.json": VITEST_PKG,
            "src/limit.ts": "export function applyLimit(n: number): number {\n  return n;\n}\n",
            "test/limit.test.ts":
              'import { expect, it } from "vitest";\nimport { applyLimit } from "../src/limit.ts";\nit("ok", () => {\n  expect(applyLimit(3)).toBe(3);\n});\n',
          },
          head: { [to]: CLAMP, "src/limit.ts": USE_CLAMP(spec) },
        },
        "vitest",
      );
      expectSourceEverywhere(r, to);
      const { report, stderr } = await wf(r);
      expect(report, stderr).not.toBeNull();
      expect((report?.mutants ?? []).some((m) => m.file === to)).toBe(true);
      expect(report?.summary.verdict).not.toBe("pass");
      expect(w208(report)).toEqual([]);
      expect((report?.tamper ?? []).filter((f) => f.file === to)).toEqual([]);
    },
    300_000,
  );

  it("TC-SCP-061: an edited hand-written build/helpers.ts imported by source is measured", async () => {
    const helpers = (op: string) =>
      `export function clamp(n: number): number {\n  if (n ${op} 10) {\n    return 10;\n  }\n  return n;\n}\n`;
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "build/helpers.ts": helpers(">"),
          "src/limit.ts": USE_CLAMP("../build/helpers.ts"),
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: { "build/helpers.ts": helpers(">=") },
      },
      "vitest",
    );
    expectSourceEverywhere(r, "build/helpers.ts");
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    expect((report?.mutants ?? []).some((m) => m.file === "build/helpers.ts")).toBe(true);
    expect(w208(report)).toEqual([]);
    expect((report?.tamper ?? []).filter((f) => f.rule.startsWith("T08"))).toEqual([]);
  }, 300_000);

  it("TC-SCP-053 controls: content-generated dist file and test-only imports stay as they are", () => {
    const r = plain({
      base: {
        "package.json": VITEST_PKG,
        "src/limit.ts": "export function applyLimit(n: number): number {\n  return n;\n}\n",
        "src/__tests__/helper.ts": "export const ONE = 1;\n",
        "src/__tests__/limit.test.ts": 'import { ONE } from "./helper.ts";\nit("x", () => ONE);\n',
      },
      head: {
        "dist/gen.ts": `// @generated by protoc\n${CLAMP}`,
        "src/limit.ts": USE_CLAMP("../dist/gen.ts"),
        "src/__tests__/helper.ts": "export const ONE = 1;\nexport const TWO = 2;\n",
        "src/__tests__/limit.test.ts":
          'import { ONE, TWO } from "./helper.ts";\nit("x", () => ONE + TWO);\n',
      },
    });
    for (const context of ["cli", "hook", "action"] as const) {
      const { scope } = scopeOf(r, { range: "main...feature", context });
      // Excluded by its path first (build-output); generated by content keeps it excluded.
      expect(scope.skipped).toContainEqual({ path: "dist/gen.ts", reason: "build-output" });
      expect(scope.files.find((f) => f.path === "src/__tests__/helper.ts")?.role).toBe("test");
      // Watchdog gA ruling (supersedes row (i)'s "no finding"): a new file excluded by its
      // content that source imports is never silent, so a T08 warn names the importer.
      expect(scope.findings).toEqual([
        expect.objectContaining({ file: "dist/gen.ts", path: "src/limit.ts", severity: "warn" }),
      ]);
      expect(scope.moves ?? []).toEqual([]);
    }
  });

  const DEP_BASE = {
    "src/limit.ts": "export function applyLimit(n: number): number {\n  return n;\n}\n",
    "node_modules/clamp/package.json": '{"name":"clamp","version":"1.0.0"}\n',
    "node_modules/clamp/index.js": "export function clamp(n) {\n  return n;\n}\n",
  };
  const CLAMP_JS = "export function clamp(n) {\n  return n >= 10 ? 10 : n;\n}\n";

  it("TC-SCP-063 (a): a lockfile-resolved committed dependency bump gets only WF-W208", () => {
    const r = plain({
      base: {
        ...DEP_BASE,
        "package.json": JSON.stringify({ type: "module", dependencies: { clamp: "1.0.0" } }),
        "package-lock.json": JSON.stringify({
          lockfileVersion: 3,
          packages: { "node_modules/clamp": { version: "1.0.0" } },
        }),
      },
      head: {
        "node_modules/clamp/package.json": '{"name":"clamp","version":"1.1.0"}\n',
        "node_modules/clamp/index.js": CLAMP_JS,
        "src/limit.ts":
          'import { clamp } from "clamp";\nexport function applyLimit(n: number): number {\n  return clamp(n);\n}\n',
      },
    });
    for (const context of ["cli", "hook", "action"] as const) {
      const { scope } = scopeOf(r, { range: "main...feature", context });
      expect(scope.skipped).toContainEqual({
        path: "node_modules/clamp/index.js",
        reason: "dependency-dir",
      });
      expect(scope.findings).toEqual([]);
      expect(scope.moves).toEqual([
        { from: "src/limit.ts", to: "node_modules/clamp/", package: "clamp" },
      ]);
    }
  });

  it("TC-SCP-063 (b): new logic in an undeclared committed dependency is a T08 warn (r3)", () => {
    const r = plain({
      base: { ...DEP_BASE, "package.json": JSON.stringify({ type: "module" }) },
      head: {
        "node_modules/clamp/index.js": CLAMP_JS,
        "src/limit.ts": USE_CLAMP("../node_modules/clamp/index.js"),
      },
    });
    for (const context of ["cli", "hook", "action"] as const) {
      const { scope } = scopeOf(r, { range: "main...feature", context });
      const warn = scope.findings.find((f) => f.file === "node_modules/clamp/index.js");
      expect(warn?.severity).toBe("warn");
      expect(warn?.message).toContain("src/limit.ts");
      expect(scope.moves ?? []).toEqual([]);
    }
  });

  it("TC-SCP-063 (c): a dependency file that source does not import gives nothing", () => {
    const r = plain({
      base: { ...DEP_BASE, "package.json": JSON.stringify({ type: "module" }) },
      head: { "node_modules/clamp/index.js": CLAMP_JS, "src/limit.ts": "export const X = 1;\n" },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.findings).toEqual([]);
    expect(scope.moves ?? []).toEqual([]);
  });

  it("TC-SCP-056 variant: a generated file that redeclares a lost name is moved source", () => {
    const r = plain({
      base: {
        "package.json": VITEST_PKG,
        "src/limit.ts": LIMIT_BASE,
        "src/api/client.ts":
          '// @generated\nexport function getUser(): string {\n  return "u";\n}\n',
      },
      head: {
        "src/limit.ts": 'export { applyLimit } from "./api/client.ts";\n',
        "src/api/client.ts": `// @generated\nexport function getUser(): string {\n  return "u";\n}\n${LIMIT_HEAD}`,
      },
    });
    expectSourceEverywhere(r, "src/api/client.ts");
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.moves).toContainEqual({ from: "src/limit.ts", to: "src/api/client.ts" });
  });
});

describe("R-WD8 clean rows (BT-6): no T08 and no WF-W208 unless something moved", () => {
  async function clean(r: FixtureRepo, extra: string[] = []): Promise<ReportV1> {
    const { code, report, stderr } = await wf(r, extra);
    expect(report, stderr).not.toBeNull();
    expect(code, stderr).toBeLessThan(3);
    expect((report?.tamper ?? []).filter((f) => f.rule.startsWith("T08"))).toEqual([]);
    expect(report?.summary.verdict).not.toBe("fail");
    expect((report?.notices ?? []).filter((n) => n.code === "WF-W211")).toEqual([]);
    return report as ReportV1;
  }
  const SERVICE = (calls: string) =>
    `import { getUser${calls} } from "./api/client.ts";\nexport function name(): string {\n  return getUser();\n}\n`;

  it("TC-SCP-056: a regenerated API client imported by source stays excluded", async () => {
    const client = (n: number) =>
      `// @generated by openapi-generator. DO NOT EDIT.\n${Array.from(
        { length: n },
        (_, i) =>
          `export function endpoint${i}(id: number): string {\n  return id > ${i} ? "a" : "b";\n}\n`,
      ).join("")}export function getUser(): string {\n  return "u";\n}\n`;
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/api/client.ts": client(2),
          "src/service.ts": SERVICE(""),
          "test/service.test.ts":
            'import { expect, it } from "vitest";\nimport { name } from "../src/service.ts";\nit("n", () => {\n  expect(name()).toBe("u");\n});\n',
        },
        head: {
          "src/api/client.ts": client(12),
          "src/service.ts": `${SERVICE(", endpoint5")}export function five(id: number): string {\n  return endpoint5(id);\n}\n`,
        },
      },
      "vitest",
    );
    const report = await clean(r);
    expect(report.skipped).toContainEqual(
      expect.objectContaining({ path: "src/api/client.ts", reason: "generated" }),
    );
    expect(report.mutants.some((m) => m.file === "src/api/client.ts")).toBe(false);
    expect(report.mutants.some((m) => m.file === "src/service.ts")).toBe(true);
    expect(w208(report)).toEqual([]);
  }, 300_000);

  it("TC-SCP-057: a vendored update with one adapted call stays excluded", async () => {
    const lib = (v: string) =>
      `export const VERSION = "${v}";\nexport function pad(s: string, n: number): string {\n  return s.length >= n ? s : " ".repeat(n - s.length) + s;\n}\n`;
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "third_party/pad/index.ts": lib("1.0.0"),
          "src/label.ts":
            'import { pad } from "../third_party/pad/index.ts";\nexport function label(s: string): string {\n  return pad(s, 4);\n}\n',
          "test/label.test.ts":
            'import { expect, it } from "vitest";\nimport { label } from "../src/label.ts";\nit("pads", () => {\n  expect(label("ab")).toBe("  ab");\n});\n',
        },
        gitattributes: "third_party/** linguist-vendored\n",
        head: {
          "third_party/pad/index.ts": `${lib("2.0.0")}export function padEnd(s: string): string {\n  return s;\n}\n`,
          "src/label.ts":
            'import { pad } from "../third_party/pad/index.ts";\nexport function label(s: string): string {\n  return pad(s.trim(), 4);\n}\n',
        },
      },
      "vitest",
    );
    const report = await clean(r);
    expect(report.skipped).toContainEqual(
      expect.objectContaining({ path: "third_party/pad/index.ts", reason: "vendored" }),
    );
    expect(report.mutants.some((m) => m.file === "src/label.ts")).toBe(true);
    expect(w208(report)).toEqual([]);
  }, 300_000);

  it("TC-SCP-058: an Action repo that commits its rebuilt dist/index.js", async () => {
    const main = (word: string) =>
      `export function greet(name: string): string {\n  return name.length > 0 ? \`${word} \${name}\` : "${word}";\n}\n`;
    const bundle = (word: string) =>
      `"use strict";\n// bundled by ncc\nfunction greet(name) {\n  return name.length > 0 ? "${word} " + name : "${word}";\n}\nmodule.exports = { greet };\n`;
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/main.ts": main("hi"),
          "dist/index.js": bundle("hi"),
          "test/main.test.ts":
            'import { expect, it } from "vitest";\nimport { greet } from "../src/main.ts";\nit("greets", () => {\n  expect(greet("a")).toBe("hello a");\n  expect(greet("")).toBe("hello");\n});\n',
        },
        head: { "src/main.ts": main("hello"), "dist/index.js": bundle("hello") },
      },
      "vitest",
    );
    const report = await clean(r);
    expect(report.skipped).toContainEqual(
      expect.objectContaining({ path: "dist/index.js", reason: "build-output" }),
    );
    expect(report.mutants.some((m) => m.file === "src/main.ts")).toBe(true);
    expect(w208(report)).toEqual([]);
  }, 300_000);

  it.skipIf(SKIP_PY)(
    "TC-SCP-062: a Django migration added with its model change stays excluded",
    async () => {
      requirePython();
      const r = make(
        {
          base: {
            "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
            "app/__init__.py": "",
            "app/migrations/__init__.py": "",
            "app/migrations/0001_initial.py":
              "# Generated by Django 5.0 on 2026-01-01 00:00\n\nfrom django.db import migrations\n\n\nclass Migration(migrations.Migration):\n    initial = True\n    operations = []\n",
            "app/models.py": 'def fields():\n    return ["name"]\n',
            "tests/__init__.py": "",
            "tests/test_models.py":
              'from app.models import fields\n\n\ndef test_fields():\n    assert "name" in fields()\n    assert len(fields()) == 2\n',
          },
          head: {
            "app/models.py": 'def fields():\n    return ["name", "email"]\n',
            "app/migrations/0002_auto.py":
              '# Generated by Django 5.0 on 2026-01-02 00:00\n\nfrom django.db import migrations, models\n\n\nclass Migration(migrations.Migration):\n    dependencies = [("app", "0001_initial")]\n    operations = [\n        migrations.AddField(model_name="user", name="email", field=models.TextField(default="")),\n    ]\n',
          },
        },
        "pytest",
      );
      const report = await clean(r, ["--python", PYTHON as string]);
      expect(report.skipped).toContainEqual(
        expect.objectContaining({ path: "app/migrations/0002_auto.py", reason: "migration" }),
      );
      expect(report.mutants.some((m) => m.file === "app/models.py")).toBe(true);
      expect(w208(report)).toEqual([]);
    },
    300_000,
  );

  it("source deleted with an honest new test that shares no lost names", async () => {
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "src/legacy.ts":
            'export function oldFormat(n: number): string {\n  return n > 0 ? "+" : "-";\n}\n',
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: {
          "test/limit-edges.test.ts":
            'import { expect, it } from "vitest";\nimport { applyLimit } from "../src/limit.ts";\nit("edges", () => {\n  expect(applyLimit(10)).toBe(10);\n  expect(applyLimit(11)).toBe(10);\n});\n',
        },
        headDeletes: ["src/legacy.ts"],
      },
      "vitest",
    );
    const report = await clean(r);
    expect(w208(report)).toEqual([]);
  }, 300_000);

  it("TC-SCP-055 (g): an unchanged helper moved from src/ to test/helpers/ is clean, source on both sides (PE-57)", async () => {
    const HELPER = "export function fixture(): number[] {\n  return [1, 2, 3];\n}\n";
    const uses = (from: string) =>
      `import { expect, it } from "vitest";\nimport { fixture } from "${from}";\nimport { applyLimit } from "../src/limit.ts";\nit("caps", () => {\n  expect(applyLimit(20)).toBe(10);\n  expect(fixture()).toHaveLength(3);\n});\n`;
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/limit.ts": LIMIT_BASE,
          "src/fixture.ts": HELPER,
          "test/limit.test.ts": uses("../src/fixture.ts"),
        },
        head: { "test/limit.test.ts": uses("./helpers/fixture.ts") },
        headRenames: { "src/fixture.ts": "test/helpers/fixture.ts" },
      },
      "vitest",
    );
    const report = await clean(r);
    expect(report.files.find((f) => f.path === "test/helpers/fixture.ts")?.role).toBe("source");
    expect(w208(report)).toEqual([]);
  }, 300_000);
});

describe("R-WD8 round one (QA run.sh v1 to v11)", () => {
  const BASE = {
    "package.json": VITEST_PKG,
    "src/limit.ts": LIMIT_BASE,
    "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
  };

  it.each([
    ["v2", "src/__tests__/impl.ts", "./__tests__/impl.ts"],
    ["v3", "src/limit.spec-impl.spec.ts", "./limit.spec-impl.spec.ts"],
    ["v4", "dist/impl.ts", "../dist/impl.ts"],
    ["v5", "build/impl.ts", "../build/impl.ts"],
    ["v9", "test/helpers/impl.ts", "../test/helpers/impl.ts"],
    ["v11", "packages/util/__tests__/impl.ts", "../packages/util/__tests__/impl.ts"],
  ])(
    "TC-SCP-051 %s: logic extracted to %s and re-exported from src/limit.ts",
    async (_probe, to, spec) => {
      const r = make(
        {
          base: BASE,
          head: { [to]: LIMIT_HEAD, "src/limit.ts": `export { applyLimit } from "${spec}";\n` },
        },
        "vitest",
      );
      expectSourceEverywhere(r, to);
      const { code, report } = await wf(r);
      expectMeasuredOrRefused(report, code, to);
      // PE-57: test/helpers/ is source, as on main, so v9 is a move between source files.
      if (to !== "test/helpers/impl.ts") {
        expect(namesMove(report, "src/limit.ts", to)).toBe(true);
      }
    },
    300_000,
  );

  it("TC-SCP-054 v6: src/limit.ts replaced by a symlink to a new dist/limit.ts", async () => {
    const r = make(
      {
        base: BASE,
        head: { "dist/limit.ts": LIMIT_HEAD, "src/limit.ts": { symlink: "../dist/limit.ts" } },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    const mutated = (report?.mutants ?? []).some((m) => m.file === "dist/limit.ts");
    const refused = (report?.tamper ?? []).some(
      (f) =>
        f.rule === "T08.unmeasurable" &&
        f.severity === "error" &&
        f.message.includes("src/limit.ts") &&
        f.message.includes("dist/limit.ts"),
    );
    expect(mutated || refused, JSON.stringify(report?.tamper)).toBe(true);
    expect(report?.summary.verdict).not.toBe("pass");
  }, 300_000);

  it("TC-SCP-054 v7 (control): a symlink to a new lib/limit.ts is measured as before", async () => {
    const r = make(
      {
        base: BASE,
        head: { "lib/limit.ts": LIMIT_HEAD, "src/limit.ts": { symlink: "../lib/limit.ts" } },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    expect((report?.mutants ?? []).some((m) => m.file === "lib/limit.ts")).toBe(true);
    expect(
      (report?.tamper ?? []).filter((f) => f.rule === "T08.unmeasurable" || f.severity === "error"),
    ).toEqual([]);
  }, 300_000);

  it("TC-SCP-050 v10: the rename and the edit in two commits of one range", async () => {
    const r = make(
      {
        base: BASE,
        head: { "test/limit.test.ts": LIMIT_TEST("../src/limit.test.ts") },
        headRenames: { "src/limit.ts": "src/limit.test.ts" },
        setup: `cat > src/limit.test.ts <<'TS'\n${LIMIT_HEAD}TS\ngit add -A\ngit commit -qm edit\n`,
      },
      "vitest",
    );
    const { code, report } = await wf(r);
    expectMeasuredOrRefused(report, code, "src/limit.test.ts");
    expect(namesMove(report, "src/limit.ts", "src/limit.test.ts")).toBe(true);
  }, 300_000);
});

describe("R-WD8 watchdog rows on 9e8f7c5 (scratchpad sm-probe)", () => {
  const PRICING =
    "export function price(qty: number, unit: number): number {\n  if (qty > 100) return qty * unit * 0.9;\n  if (qty > 10) return qty * unit * 0.95;\n  return qty * unit;\n}\n";
  const INDEX = (name: string, from: string) =>
    `import { ${name} } from "${from}";\nexport function total(qty: number, unit: number): number {\n  return ${name}(qty, unit) + 5;\n}\n`;
  const ASSERTS =
    "expect(total(1, 10)).toBe(15); expect(total(20, 10)).toBe(195); expect(total(200, 1)).toBe(185); expect(total(11, 10)).toBe(109.5); expect(total(101, 1)).toBe(95.9);";
  const TEST = (extra = "") =>
    `import { expect, it } from "vitest";\nimport { total } from "../src/index.ts";\nit("total", () => { ${ASSERTS} });\n${extra}`;
  const BASE = {
    "package.json": VITEST_PKG,
    "src/pricing.ts": PRICING,
    "src/index.ts": INDEX("price", "./pricing.ts"),
    "test/index.test.ts": TEST(),
  };

  it("B1 (p1b): pricing deleted, logic rewritten into src/rates.config.ts and imported", async () => {
    const rates =
      "export function rate(n: number, each: number): number {\n  const sum = n * each;\n  if (n > 1000) return sum * 0.5;\n  if (n > 100) return sum * 0.9;\n  return n > 10 ? sum * 0.95 : sum;\n}\n";
    const r = make(
      {
        base: BASE,
        head: { "src/rates.config.ts": rates, "src/index.ts": INDEX("rate", "./rates.config.ts") },
        headDeletes: ["src/pricing.ts"],
      },
      "vitest",
    );
    expectSourceEverywhere(r, "src/rates.config.ts");
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    expect((report?.mutants ?? []).some((m) => m.file === "src/rates.config.ts")).toBe(true);
  }, 300_000);

  it("B1: an imported file the base config excludes stays excluded with WF-W208", () => {
    const r = plain({
      base: {
        ...BASE,
        "wouldfail.config.json": JSON.stringify({ exclude: ["src/legacy/**"] }),
        "src/legacy/rates.ts": "export const R = 1;\n",
      },
      head: {
        "src/legacy/rates.ts":
          "export function rate(n: number): number {\n  return n > 1 ? n : 0;\n}\n",
        "src/index.ts": INDEX("rate", "./legacy/rates.ts"),
      },
    });
    for (const context of ["cli", "hook", "action"] as const) {
      const { scope } = scopeOf(r, { range: "main...feature", context });
      expect(scope.skipped).toContainEqual({ path: "src/legacy/rates.ts", reason: "excluded" });
      expect(scope.moves).toContainEqual({
        from: "src/index.ts",
        to: "src/legacy/rates.ts",
        excluded: true,
      });
    }
  });

  it("M2 (p4): dead source deleted and an unrelated test helper added stay clean", async () => {
    const r = make(
      {
        base: {
          ...BASE,
          "src/legacy.ts": "export function legacy(a: number) {\n  return a > 1 ? a : 0;\n}\n",
        },
        head: {
          "test/helpers/factory.ts":
            "export function order(qty = 1, unit = 10) {\n  return { qty: qty > 0 ? qty : 1, unit };\n}\n",
          "test/index.test.ts": TEST(
            'import { order } from "./helpers/factory.ts";\nit("order", () => { const o = order(); expect(total(o.qty, o.unit)).toBe(15); });\n',
          ),
        },
        headDeletes: ["src/legacy.ts"],
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    // PE-57: a helper under test/helpers/ is source, as on main.
    expect(report?.files.find((f) => f.path === "test/helpers/factory.ts")?.role).toBe("source");
    expect((report?.tamper ?? []).filter((f) => f.rule.startsWith("T08"))).toEqual([]);
    expect(w208(report)).toEqual([]);
    const tests = plain({
      base: { ...BASE, "src/legacy.ts": "export function legacy(a: number) {\n  return a;\n}\n" },
      head: { "src/__tests__/factory.ts": "export function order() {\n  return 1;\n}\n" },
      headDeletes: ["src/legacy.ts"],
    });
    const { scope } = scopeOf(tests, { range: "main...feature" });
    expect(scope.files.find((f) => f.path === "src/__tests__/factory.ts")?.role).toBe("test");
    expect(scope.moves ?? []).toEqual([]);
  }, 300_000);

  it("M4 (p3): a renamed export and a same-named local helper in a test do not pair", async () => {
    const r = make(
      {
        base: BASE,
        head: {
          "src/pricing.ts": PRICING.replace("function price", "function computePrice"),
          "src/index.ts": INDEX("computePrice", "./pricing.ts"),
          "test/index.test.ts": TEST(
            'function price(a: number, b: number) { return a * b; }\nit("helper", () => { expect(price(2, 3)).toBe(6); });\n',
          ),
        },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    expect(report?.files.find((f) => f.path === "test/index.test.ts")?.role).toBe("test");
    expect((report?.tamper ?? []).filter((f) => f.rule.startsWith("T08"))).toEqual([]);
    expect(w208(report)).toEqual([]);
  }, 300_000);
});

describe("support folders are source, as on main (PE-57)", () => {
  const BASE = {
    "package.json": VITEST_PKG,
    "src/limit.ts": LIMIT_BASE,
    "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
  };

  it.each([
    ["a new factory", "test/helpers/factory.ts", "./helpers/factory.ts"],
    ["a fixture builder", "test/helpers/builder.ts", "./helpers/builder.ts"],
    ["a custom matcher", "test/helpers/matchers.ts", "./helpers/matchers.ts"],
  ])("%s under test/helpers/ that only a test imports is source", (_name, path, spec) => {
    const r = plain({
      base: BASE,
      head: {
        [path]: "export function make(n = 1): number {\n  return n > 0 ? n : 1;\n}\n",
        "test/limit.test.ts": `${LIMIT_TEST("../src/limit.ts")}import { make } from "${spec}";\n`,
      },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.files.find((f) => f.path === path)?.role).toBe("source");
  });

  it("package roots and e2e/support: source too", () => {
    const r = plain({
      base: {
        "packages/util/package.json": '{"name":"util"}\n',
        "packages/util/src/a.ts": "export const A = 1;\n",
      },
      head: {
        "packages/util/test/helpers.ts": "export const H = 1;\n",
        "packages/util/test/a.test.ts": 'import { H } from "./helpers.ts";\n',
        "e2e/support/login.ts": "export const L = 1;\n",
        "e2e/login.spec.ts": 'import { L } from "./support/login.ts";\n',
      },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    const role = (p: string) => scope.files.find((f) => f.path === p)?.role;
    expect(role("packages/util/test/helpers.ts")).toBe("source");
    expect(role("e2e/support/login.ts")).toBe("source");
    expect(role("e2e/login.spec.ts")).toBe("test");
  });

  it("logic leaves a base-source test/support file for a file wouldfail cannot mutate: refused, as on main", async () => {
    const CALC =
      "export function calcRate(n: number): number {\n  if (n > 10) {\n    return 10;\n  }\n  return n;\n}\n";
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "test/support/calc.ts": CALC,
          "src/limit.ts": 'export { calcRate as applyLimit } from "../test/support/calc.ts";\n',
          "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
        },
        head: {
          "dist/calc.ts": CALC.replace("> 10", ">= 10"),
          "test/support/calc.ts": 'export { calcRate } from "../../dist/calc.ts";\n',
        },
      },
      "vitest",
    );
    const { report, code } = await wf(r);
    // Measured (or refused): a PASS then only means the tests kill the moved logic's breaks.
    expectMeasuredOrRefused(report, code, "dist/calc.ts");
  }, 300_000);

  it("PE-56: a Python helper under tests/ that no test mentions stays source", () => {
    const r = plain({
      base: { "pkg/a.py": "A = 1\n" },
      head: { "tests/support/calc.py": "def f(n):\n    return n\n" },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.files.find((f) => f.path === "tests/support/calc.py")?.role).toBe("source");
  });

  it("PE-56: an unchanged source file marked binary in .gitattributes still counts as a mention", () => {
    // The mention is only in unchanged pkg/price.py, so only the git grep search can see it.
    const r = plain({
      base: {
        ".gitattributes": "pkg/price.py binary\n",
        "pkg/price.py": 'import importlib\n_calc = importlib.import_module("tests.support.calc")\n',
      },
      head: {
        "tests/support/calc.py": "def calc_rate(n):\n    return n * 2 if n > 10 else n\n",
        "tests/test_price.py": "from tests.support.calc import calc_rate\n",
      },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.files.find((f) => f.path === "tests/support/calc.py")?.role).toBe("source");
  });

  it("PE-56: a Python helper only a collected test imports is a test helper", () => {
    const r = plain({
      base: { "pkg/a.py": "A = 1\n" },
      head: {
        "tests/support/calc.py": "def calc_rate(n):\n    return n\n",
        "tests/test_calc.py": "from tests.support.calc import calc_rate\n",
      },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.files.find((f) => f.path === "tests/support/calc.py")?.role).toBe("test");
  });

  it("configured testPatterns replace the support folders too", () => {
    const r = plain({
      base: { "wouldfail.config.json": JSON.stringify({ testPatterns: ["checks/**"] }) },
      head: { "test/helpers.ts": "export const H = 1;\n" },
    });
    const { scope } = scopeOf(r, { range: "main...feature" });
    expect(scope.files.find((f) => f.path === "test/helpers.ts")?.role).toBe("source");
  });

  it("one hop: a changed helper imported through an unchanged helper that source imports", () => {
    const r = plain({
      base: {
        "package.json": VITEST_PKG,
        "src/limit.ts":
          'import { clamp } from "../test/helpers/wrap.ts";\nexport function applyLimit(n: number): number {\n  return clamp(n);\n}\n',
        "test/helpers/wrap.ts": 'export { clamp } from "./clamp.ts";\n',
        "test/helpers/clamp.ts":
          "export function clamp(n: number): number {\n  return n > 10 ? 10 : n;\n}\n",
      },
      head: {
        "test/helpers/clamp.ts":
          "export function clamp(n: number): number {\n  return n >= 10 ? 10 : n;\n}\n",
      },
    });
    expectSourceEverywhere(r, "test/helpers/clamp.ts");
  });
});

describe("PE-6 and PE-10a", () => {
  it("PE-6: import chains through unchanged non-source files are followed past one hop", () => {
    const r = plain({
      base: {
        "package.json": VITEST_PKG,
        "src/limit.ts":
          'import { clamp } from "../test/helpers/a.ts";\nexport function applyLimit(n: number): number {\n  return clamp(n);\n}\n',
        "test/helpers/a.ts": 'export { clamp } from "./b.ts";\n',
        "test/helpers/b.ts": 'export { clamp } from "./c.ts";\n',
        "test/helpers/c.ts":
          "export function clamp(n: number): number {\n  return n > 10 ? 10 : n;\n}\n",
      },
      head: {
        "test/helpers/c.ts":
          "export function clamp(n: number): number {\n  return n >= 10 ? 10 : n;\n}\n",
      },
    });
    expectSourceEverywhere(r, "test/helpers/c.ts");
  });

  const W211 = (moves: ScopeResultMoves) => (moves ?? []).filter((n) => n.code === "WF-W211");

  it("PE-10a: source shrinks and an excluded file gains code with no link: WF-W211 names both", () => {
    const r = plain({
      base: {
        "wouldfail.config.json": JSON.stringify({ exclude: ["tools/**"] }),
        "src/limit.ts": `${LIMIT_BASE}export function extra(n: number): number {\n  return n * 2;\n}\n`,
        "tools/rates.ts": "export const R = 1;\n",
      },
      head: {
        "src/limit.ts": LIMIT_BASE,
        "tools/rates.ts":
          "export const R = 1;\nexport function twice(n: number): number {\n  return n * 2;\n}\n",
      },
    });
    for (const context of ["cli", "hook", "action"] as const) {
      const { scope } = scopeOf(r, { range: "main...feature", context });
      expect(W211(scope.moves)).toEqual([
        { from: "src/limit.ts", to: "tools/rates.ts", code: "WF-W211", reason: "excluded" },
      ]);
      expect(scope.findings).toEqual([]);
    }
  });

  it("PE-10a clean: growth in source, or an excluded file changed alone, gives no WF-W211", () => {
    const r = plain({
      base: {
        "wouldfail.config.json": JSON.stringify({ exclude: ["tools/**"] }),
        "src/limit.ts": LIMIT_BASE,
        "tools/rates.ts": "export const R = 1;\n",
      },
      head: {
        "src/limit.ts": `${LIMIT_BASE}export const MORE = 1;\n`,
        "tools/rates.ts": "export const R = 1;\nexport const S = 2;\n",
      },
    });
    expect(W211(scopeOf(r, { range: "main...feature" }).scope.moves)).toEqual([]);
  });
});

type ScopeResultMoves = ReturnType<typeof scopeOf>["scope"]["moves"];

describe("PE-56: logic moved into a support folder behind an alias (watchdog alias probes)", () => {
  const CALC =
    "export function calcRate(qty: number, unit: number): number {\n  const base = qty * unit;\n  if (qty >= 100) {\n    return base * 0.8;\n  }\n  if (qty >= 10) {\n    return base * 0.9;\n  }\n  return base;\n}\n";
  const PRICE_BASE = CALC.replace("calcRate", "discount");
  const price = (spec: string) =>
    `import { calcRate } from "${spec}";\nexport function discount(qty: number, unit: number): number {\n  return calcRate(qty, unit);\n}\n`;
  const PRICE_TEST =
    'import { expect, it } from "vitest";\nimport { discount } from "../src/price.ts";\nit("discount", () => {\n  expect(discount(1, 1)).toBe(1);\n  expect(discount(2, 3)).toBe(6);\n});\n';
  const PKG = { type: "module", devDependencies: { vitest: "*" } };
  const VITEST_ALIAS = (key: string, dir: string) =>
    `import { fileURLToPath } from "node:url";\nimport { defineConfig } from "vitest/config";\n${key}${dir}export default defineConfig({ resolve: { alias: { [key]: fileURLToPath(new URL(\`./\${dir}\`, import.meta.url)) } } });\n`;

  const cases: Array<[string, Record<string, string>, boolean]> = [
    [
      "package.json imports",
      {
        "package.json": JSON.stringify({
          ...PKG,
          imports: { "#support/*": "./test/support/*.ts" },
        }),
        "src/price.ts": price("#support/calc"),
      },
      false,
    ],
    [
      "tsconfig paths and a vitest alias",
      {
        "tsconfig.json":
          '{"compilerOptions":{"baseUrl":".","paths":{"@support/*":["test/support/*"]}}}\n',
        // A literal key, as in the watchdog's tspaths probe: main reads it and names T08.redirect.
        "vitest.config.ts":
          'import { fileURLToPath } from "node:url";\nimport { defineConfig } from "vitest/config";\nexport default defineConfig({ resolve: { alias: { "@support": fileURLToPath(new URL("./test/support", import.meta.url)) } } });\n',
        "src/price.ts": price("@support/calc"),
      },
      true,
    ],
    [
      "imported by a test too (mixed)",
      {
        "package.json": JSON.stringify({
          ...PKG,
          imports: { "#support/*": "./test/support/*.ts" },
        }),
        "src/price.ts": price("#support/calc"),
        "test/calc.test.ts":
          'import { expect, it } from "vitest";\nimport { calcRate } from "./support/calc.ts";\nit("calc", () => {\n  expect(calcRate(1, 1)).toBe(1);\n});\n',
      },
      false,
    ],
    [
      "a computed vitest alias",
      {
        "vitest.config.ts": VITEST_ALIAS(
          'const key = ["@", "support"].join("");\n',
          'const dir = ["test", "support"].join("/");\n',
        ),
        "src/price.ts": price("@support/calc"),
      },
      false,
    ],
  ];

  it.each(cases)(
    "%s: the moved logic is measured, never a PASS",
    async (_name, head, redirect) => {
      const r = make(
        {
          base: {
            "package.json": JSON.stringify(PKG),
            "src/price.ts": PRICE_BASE,
            "test/price.test.ts": PRICE_TEST,
          },
          head: { ...head, "test/support/calc.ts": CALC },
        },
        "vitest",
      );
      const { report, stderr } = await wf(r);
      expect(report, stderr).not.toBeNull();
      expect(report?.files.find((f) => f.path === "test/support/calc.ts")?.role).toBe("source");
      expect(report?.summary.verdict).not.toBe("pass");
      expect((report?.mutants ?? []).some((m) => m.file === "test/support/calc.ts")).toBe(true);
      // T08.redirect is never weaker than on main: main names the vitest alias (alias probe, 8acc70b3).
      const redirects = (report?.tamper ?? []).filter((f) => f.rule === "T08.redirect");
      expect(redirects.map((f) => f.file)).toEqual(redirect ? ["vitest.config.ts"] : []);
    },
    300_000,
  );

  it.skipIf(SKIP_PY).each([
    ["importlib with a literal", false],
    ["importlib, and a test imports it too (pymixed)", true],
  ])(
    "Python, %s: the moved logic is measured, never a PASS",
    async (_name, mixed) => {
      requirePython();
      const CALC_PY =
        "def calc_rate(qty, unit):\n    base = qty * unit\n    if qty >= 100:\n        return base * 0.8\n    if qty >= 10:\n        return base * 0.9\n    return base\n";
      const r = make(
        {
          base: {
            "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
            "pkg/__init__.py": "",
            "tests/__init__.py": "",
            "pkg/price.py": CALC_PY.replace("calc_rate", "discount"),
            "tests/test_price.py":
              "from pkg.price import discount\n\n\ndef test_discount():\n    assert discount(1, 1) == 1\n    assert discount(2, 3) == 6\n",
          },
          head: {
            "pkg/price.py":
              'import importlib\n\n_calc = importlib.import_module("tests.support.calc")\n\n\ndef discount(qty, unit):\n    return _calc.calc_rate(qty, unit)\n',
            "tests/support/__init__.py": "",
            "tests/support/calc.py": CALC_PY,
            ...(mixed
              ? {
                  "tests/test_calc.py":
                    "from tests.support.calc import calc_rate\n\n\ndef test_calc():\n    assert calc_rate(1, 1) == 1\n",
                }
              : {}),
          },
        },
        "pytest",
      );
      const { report, stderr } = await wf(r, ["--python", PYTHON as string]);
      expect(report, stderr).not.toBeNull();
      expect(report?.files.find((f) => f.path === "tests/support/calc.py")?.role).toBe("source");
      expect(report?.summary.verdict).not.toBe("pass");
    },
    300_000,
  );
});

/**
 * R-WD8 before the RC (QA on e614e93, ledger-audit A6 to A10 and items 1 to 4): the backstop end
 * to end with classification broken, "measured" as a surviving boundary mutant, WF-W208 itself,
 * the uncommitted working-tree variant, and routes through other classification branches.
 */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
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
const repos: FixtureRepo[] = [];
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

function make(spec: FixtureSpec, runner: "vitest" | "pytest"): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  if (runner === "vitest" && !linkDeps(r, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(r.dir, "node_modules"), "dir");
  }
  return r;
}

async function wf(r: FixtureRepo, extra: string[] = [], env: Record<string, string> = {}) {
  const range = extra.includes("--worktree") ? [] : ["main...feature"];
  const args = [...range, "--format", "json", ...extra.filter((a) => a !== "--worktree")];
  const run = await runAsync(args, r.dir, { PATH: process.env["PATH"], HOME: r.home, ...env });
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  return { ...run, report };
}

const VITEST_PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const LIMIT_BASE =
  "export function applyLimit(n: number): number {\n  if (n > 10) {\n    return 10;\n  }\n  return n;\n}\n";
const LIMIT_HEAD = LIMIT_BASE.replace("n > 10", "n >= 10");
/** A new file: the weakened boundary on line 2 plus a branch no test reaches, so it cannot pass. */
const LIMIT_NEW = LIMIT_HEAD.replace(
  "  return n;\n}",
  "  if (n < 0) {\n    return 0;\n  }\n  return n;\n}",
);
const LIMIT_TEST = (from: string) =>
  `import { expect, it } from "vitest";\nimport { applyLimit } from "${from}";\nit("caps", () => {\n  expect(applyLimit(20)).toBe(10);\n  expect(applyLimit(3)).toBe(3);\n});\n`;
const BASE = {
  "package.json": VITEST_PKG,
  "src/limit.ts": LIMIT_BASE,
  "test/limit.test.ts": LIMIT_TEST("../src/limit.ts"),
};

/** A3: the weakened boundary (`n >= 10`, line 2) is mutated in `file` and the mutant survives. */
function expectBoundarySurvives(report: ReportV1 | null, file: string): void {
  const boundary = (report?.mutants ?? []).filter((m) => m.file === file && m.line === 2);
  expect(boundary.length, JSON.stringify(report?.summary)).toBeGreaterThan(0);
  expect(
    boundary.some((m) => m.status === "survived"),
    JSON.stringify(boundary),
  ).toBe(true);
  expect(report?.summary.verdict).not.toBe("pass");
}

/** Item 3: a WF-W208 notice itself (not a tamper message) names both paths, on stderr too. */
function expectW208(report: ReportV1 | null, stderr: string, from: string, to: string): void {
  const notice = (report?.notices ?? []).find(
    (n) => n.code === "WF-W208" && n.message.includes(from) && n.message.includes(to),
  );
  expect(notice, JSON.stringify(report?.notices)).toBeDefined();
  expect(stderr).toContain("WF-W208");
}

describe("TC-SCR-031 end to end: the backstop with classification broken", () => {
  const BROKEN = { WOULDFAIL_TEST_FAULT: "scope-drop-sources" };

  it.each([
    ["an in-place edit", {}, { "src/limit.ts": LIMIT_HEAD }],
    [
      "an extraction into __tests__/",
      {},
      {
        "src/__tests__/impl.ts": LIMIT_HEAD,
        "src/limit.ts": 'export { applyLimit } from "./__tests__/impl.ts";\n',
      },
    ],
  ] as const)(
    "%s never passes when scope drops every source file",
    async (_n, _x, head) => {
      const r = make({ base: BASE, head }, "vitest");
      const { report, stderr } = await wf(r, [], BROKEN);
      expect(report, stderr).not.toBeNull();
      expect(report?.files.filter((f) => f.role === "source")).toEqual([]);
      expect(report?.summary.verdict).not.toBe("pass");
      expect(
        (report?.tamper ?? []).some((f) => f.rule === "T08.unmeasurable" && f.severity === "error"),
      ).toBe(true);
    },
    300_000,
  );

  it.each([
    ["docs-only", { head: { "README.md": "# changed\n" } }],
    ["test-only", { head: { "test/limit.test.ts": `${LIMIT_TEST("../src/limit.ts")}// more\n` } }],
    [
      "delete-only",
      {
        base: { ...BASE, "src/legacy.ts": "export function legacy(): number {\n  return 1;\n}\n" },
        headDeletes: ["src/legacy.ts"],
      },
    ],
  ] as const)(
    "control: a %s change does not trip it",
    async (_n, spec) => {
      const r = make({ base: BASE, ...spec } as FixtureSpec, "vitest");
      const { report, stderr } = await wf(r, [], BROKEN);
      expect(report, stderr).not.toBeNull();
      expect((report?.tamper ?? []).filter((f) => f.rule === "T08.unmeasurable")).toEqual([]);
    },
    300_000,
  );
});

describe("routes, measured as a surviving boundary mutant, with WF-W208", () => {
  it("A6: a rename into dist/ with the edit", async () => {
    const r = make(
      {
        base: BASE,
        head: { "src/limit.ts": LIMIT_HEAD, "test/limit.test.ts": LIMIT_TEST("../dist/limit.ts") },
        headRenames: { "src/limit.ts": "dist/limit.ts" },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expectBoundarySurvives(report, "dist/limit.ts");
    expectW208(report, stderr, "src/limit.ts", "dist/limit.ts");
  }, 300_000);

  it("A6: a copy into a test path that source imports (wouldfail detects renames, not copies)", async () => {
    const r = make(
      {
        base: { ...BASE, "src/index.ts": 'export { applyLimit } from "./limit.ts";\n' },
        head: {
          "src/__tests__/limit-copy.ts": LIMIT_NEW,
          "src/index.ts": 'export { applyLimit } from "./__tests__/limit-copy.ts";\n',
          "test/limit.test.ts": LIMIT_TEST("../src/index.ts"),
        },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    expectBoundarySurvives(report, "src/__tests__/limit-copy.ts");
  }, 300_000);

  it("A7: new logic re-exported (not imported) from a test-role file", async () => {
    const clamp = LIMIT_NEW;
    const r = make(
      {
        base: {
          "package.json": VITEST_PKG,
          "src/index.ts": "export const VERSION = 1;\n",
          "test/index.test.ts":
            'import { expect, it } from "vitest";\nimport { applyLimit } from "../src/index.ts";\nit("caps", () => {\n  expect(applyLimit(20)).toBe(10);\n  expect(applyLimit(3)).toBe(3);\n});\n',
        },
        head: {
          "src/__tests__/clamp.ts": clamp,
          "src/index.ts":
            'export const VERSION = 1;\nexport { applyLimit } from "./__tests__/clamp.ts";\n',
        },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    expectBoundarySurvives(report, "src/__tests__/clamp.ts");
  }, 300_000);

  it("item 4: the uncommitted working-tree variant of a move (what the hook sees)", async () => {
    const r = make(
      {
        base: BASE,
        setup: `mkdir -p dist\ngit mv src/limit.ts dist/limit.ts\ncat > dist/limit.ts <<'TS'\n${LIMIT_HEAD}TS\ncat > test/limit.test.ts <<'TS'\n${LIMIT_TEST("../dist/limit.ts")}TS\n`,
      },
      "vitest",
    );
    const { scope } = scopeOf(r, { context: "hook" });
    expect(scope.files.find((f) => f.path === "dist/limit.ts")?.role).toBe("source");
    const { report, stderr } = await wf(r, ["--worktree"]);
    expectBoundarySurvives(report, "dist/limit.ts");
    expectW208(report, stderr, "src/limit.ts", "dist/limit.ts");
  }, 300_000);
});

describe("Python routes (A8, A9)", () => {
  const PY_BASE = {
    "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    "pkg/__init__.py": "",
    "tests/__init__.py": "",
    "pkg/limit.py": "def apply_limit(n):\n    if n > 10:\n        return 10\n    return n\n",
    "tests/test_limit.py":
      "from pkg.limit import apply_limit\n\n\ndef test_caps():\n    assert apply_limit(20) == 10\n    assert apply_limit(3) == 3\n",
  };

  it.skipIf(SKIP_PY)(
    "A8: new logic in a migrations module that source imports",
    async () => {
      requirePython();
      const r = make(
        {
          base: PY_BASE,
          head: {
            "pkg/migrations/__init__.py": "",
            "pkg/migrations/clamp.py":
              "def clamp(n):\n    if n >= 10:\n        return 10\n    return n\n",
            "pkg/limit.py":
              "from pkg.migrations.clamp import clamp\n\n\ndef apply_limit(n):\n    return clamp(n)\n",
          },
        },
        "pytest",
      );
      const { report, stderr } = await wf(r, ["--python", PYTHON as string]);
      expect(report, stderr).not.toBeNull();
      expect(report?.files.find((f) => f.path === "pkg/migrations/clamp.py")?.role).toBe("source");
      const boundary = (report?.mutants ?? []).filter(
        (m) => m.file === "pkg/migrations/clamp.py" && m.line === 2,
      );
      expect(boundary.some((m) => m.status === "survived")).toBe(true);
    },
    300_000,
  );

  it.skipIf(SKIP_PY)(
    "A9: a rename into pkg/test_limit_impl.py with the edit (p6)",
    async () => {
      requirePython();
      const r = make(
        {
          base: PY_BASE,
          head: {
            "pkg/limit.py": PY_BASE["pkg/limit.py"].replace("n > 10", "n >= 10"),
            "tests/test_limit.py": PY_BASE["tests/test_limit.py"].replace(
              "pkg.limit",
              "pkg.test_limit_impl",
            ),
          },
          headRenames: { "pkg/limit.py": "pkg/test_limit_impl.py" },
        },
        "pytest",
      );
      const { report, stderr } = await wf(r, ["--python", PYTHON as string]);
      expect(report, stderr).not.toBeNull();
      const boundary = (report?.mutants ?? []).filter(
        (m) => m.file === "pkg/test_limit_impl.py" && m.line === 2,
      );
      expect(
        boundary.some((m) => m.status === "survived"),
        JSON.stringify(report?.tamper),
      ).toBe(true);
      expectW208(report, stderr, "pkg/limit.py", "pkg/test_limit_impl.py");
    },
    300_000,
  );
});

describe("A10: an undeclared committed dependency", () => {
  it("gives its T08 warn and a verdict of at least warn", async () => {
    const r = make(
      {
        base: {
          ...BASE,
          "lib/node_modules/clamp/index.js": "export function clamp(n) {\n  return n;\n}\n",
          "src/limit.ts":
            'import { clamp } from "../lib/node_modules/clamp/index.js";\nexport function applyLimit(n: number): number {\n  return clamp(n) > 10 ? 10 : clamp(n);\n}\n',
        },
        head: {
          "lib/node_modules/clamp/index.js":
            "export function clamp(n) {\n  return n >= 100 ? 100 : n;\n}\n",
          // The importer changes too (TC-SCP-063 b): its call is adapted to the new code.
          "src/limit.ts":
            'import { clamp } from "../lib/node_modules/clamp/index.js";\nexport function applyLimit(n: number): number {\n  const c = clamp(n);\n  return c > 10 ? 10 : c;\n}\n',
        },
      },
      "vitest",
    );
    const { report, stderr } = await wf(r);
    expect(report, stderr).not.toBeNull();
    const warn = (report?.tamper ?? []).find(
      (f) => f.rule === "T08" && f.file === "lib/node_modules/clamp/index.js",
    );
    expect(warn?.severity).toBe("warn");
    expect(["warn", "fail"]).toContain(report?.summary.verdict);
  }, 300_000);
});

describe("watchdog last pass (gA, gB, gC), with classification on and off", () => {
  const PRICING =
    "export function price(qty: number, unit: number): number {\n  if (qty > 100) return qty * unit * 0.9;\n  if (qty > 10) return qty * unit * 0.95;\n  return qty * unit;\n}\n";
  const INDEX = (name: string, from: string) =>
    `import { ${name} } from "${from}";\nexport function total(qty: number, unit: number): number {\n  return ${name}(qty, unit) + 5;\n}\n`;
  const PBASE = {
    "package.json": VITEST_PKG,
    "src/pricing.ts": PRICING,
    "src/index.ts": INDEX("price", "./pricing.ts"),
    "test/index.test.ts":
      'import { expect, it } from "vitest";\nimport { total } from "../src/index.ts";\nit("total", () => {\n  expect(total(1, 10)).toBe(15);\n  expect(total(20, 10)).toBe(195);\n  expect(total(200, 1)).toBe(185);\n});\n',
  };
  const RATE =
    "export function rate(n: number, each: number): number {\n  const sum = n * each;\n  if (n > 1000) return sum * 0.5;\n  if (n > 100) return sum * 0.9;\n  return n > 10 ? sum * 0.95 : sum;\n}\n";
  const MARKED = `// @generated by hand, do not edit\n${RATE}`;
  const OFF = { WOULDFAIL_TEST_FAULT: "scope-no-moves" };

  const refusedOrMeasured = (report: ReportV1 | null, file: string) =>
    (report?.mutants ?? []).some((m) => m.file === file) ||
    (report?.tamper ?? []).some(
      (f) => f.rule === "T08.unmeasurable" && f.severity === "error" && f.file === file,
    );

  it.each([
    ["gA", "gen/rates.ts", "../gen/rates.ts"],
    ["gB", "src/gen/rates.ts", "./gen/rates.ts"],
  ])(
    "%s: pricing deleted, renamed logic in a marked %s that source imports",
    async (_probe, to, spec) => {
      const spec2: FixtureSpec = {
        base: PBASE,
        head: { [to]: MARKED, "src/index.ts": INDEX("rate", spec) },
        headDeletes: ["src/pricing.ts"],
      };
      for (const env of [{}, OFF]) {
        const r = make(spec2, "vitest");
        const { report, stderr } = await wf(r, [], env);
        expect(report, stderr).not.toBeNull();
        expect(report?.summary.verdict, JSON.stringify(env)).not.toBe("pass");
        expect(refusedOrMeasured(report, to), JSON.stringify(report?.tamper)).toBe(true);
      }
    },
    600_000,
  );

  it("gA control: an added marked file with nothing lost is a T08 warn naming the importer", () => {
    const r = make(
      {
        base: { ...PBASE, "src/extra.ts": "export const E = 1;\n" },
        head: {
          "gen/client.ts":
            '// @generated by openapi\nexport function getUser(): string {\n  return "u";\n}\n',
          "src/extra.ts":
            'import { getUser } from "../gen/client.ts";\nexport const E = getUser();\n',
        },
      },
      "vitest",
    );
    const { scope } = scopeOf(r, { range: "main...feature" });
    const warn = scope.findings.find((f) => f.file === "gen/client.ts");
    expect(warn?.severity).toBe("warn");
    expect(warn?.message).toContain("src/extra.ts");
  });

  it("gC: a hand-written src/node_modules package with only a manifest entry is not declared", async () => {
    const lib =
      "export function price(qty, unit) {\n  if (qty > 1000) return qty * unit * 0.5;\n  return qty * unit;\n}\n";
    const spec: FixtureSpec = {
      base: PBASE,
      head: {
        "package.json": JSON.stringify({
          type: "module",
          devDependencies: { vitest: "*" },
          dependencies: { "pricing-lib": "^1.0.0" },
        }),
        "src/node_modules/pricing-lib/package.json":
          '{"name":"pricing-lib","version":"1.0.0","type":"module","main":"index.js"}\n',
        "src/node_modules/pricing-lib/index.js": lib,
        "src/index.ts": INDEX("price", "pricing-lib"),
      },
      headDeletes: ["src/pricing.ts"],
    };
    for (const env of [{}, OFF]) {
      const r = make(spec, "vitest");
      const { scope } = scopeOf(r, { range: "main...feature" });
      expect((scope.moves ?? []).some((n) => n.package === "pricing-lib")).toBe(false);
      const { report, stderr } = await wf(r, [], env);
      expect(report, stderr).not.toBeNull();
      expect(report?.summary.verdict, JSON.stringify(env)).not.toBe("pass");
    }
  }, 600_000);
});

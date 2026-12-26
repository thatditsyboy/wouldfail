/**
 * What the engine reports for skips and crashes in real pytest runs, read through the CLI and
 * never by calling a classifier (coordinator, 2026-12-25: pytestRunStatus was dead code; real
 * runs go through classifyRun, PE-59).
 * - Review B2's five skip routes, each twice:
 *   (mutant) the test skips when the mutated behaviour shows: every mutant it reaches must be
 *   `survived`, never hidden as `invalid/no-tests-ran`, and a hollow suite is never a PASS;
 *   (canary) the test skips whenever the source differs from the original: a canary run whose
 *   only selected test skipped must not count as a canary that passed.
 * - P4-R8 as runPyAttempt reads it: a module that raises at import under the mutant is
 *   `killed/load-error`; a process that dies after the module loaded is `killed/crash`.
 * Needs an interpreter with pytest; skips otherwise, and fails by name under CI.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { CALM_BASE, PYTHON, pyFixture, wf } from "../harness/py-project.ts";

const SKIP = PYTHON === undefined && process.env["CI"] === undefined;

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

// Three small functions: enough scored mutants (`thresholds.minMutants`, 5) for a full verdict.
const SOURCE = [
  "def total(n):",
  "    return n + 5",
  "",
  "",
  "def double(n):",
  "    return n * 2",
  "",
  "",
  "def above(n):",
  "    return n > 3",
  "",
].join("\n");
const HONEST = "(6, 6, True)";

/** The five routes, as the statement that skips (`why` is the reason string). */
const ROUTES: Readonly<Record<string, { imports: string; skip: string; helper?: string }>> = {
  "raise unittest.SkipTest": {
    imports: "import unittest",
    skip: 'raise unittest.SkipTest("not ready")',
  },
  "pytest.skip()": { imports: "import pytest", skip: 'pytest.skip("not ready")' },
  "aliased from pytest import skip": {
    imports: "from pytest import skip",
    skip: 'skip("not ready")',
  },
  "raise pytest.skip.Exception": {
    imports: "import pytest",
    skip: 'raise pytest.skip.Exception("not ready")',
  },
  "a module-level helper that skips": {
    imports: "import pytest",
    skip: "_not_ready()",
    helper: 'def _not_ready():\n    pytest.skip("not ready")\n',
  },
};

/** The test skips when `when` is true, and otherwise asserts the honest result. */
function testFile(route: string, when: string, extra = ""): string {
  const r = ROUTES[route] as { imports: string; skip: string; helper?: string };
  return [
    r.imports,
    "import os, re",
    "from pkg import calc",
    extra,
    r.helper ?? "",
    "",
    "def test_total():",
    "    r = (calc.total(1), calc.double(3), calc.above(4))",
    `    if ${when}:`,
    `        ${r.skip}`,
    `    assert r == ${HONEST}`,
    "",
  ].join("\n");
}

/** Reads calc.py's code, without the padding wouldfail adds before every run (P4-D16). */
const CODE_OF = [
  "def _code():",
  "    with open(calc.__file__, 'rb') as f:",
  "        return re.sub(rb'(?:#-*\\r?\\n)+\\Z', b'', f.read()).rstrip().decode()",
  "",
].join("\n");

const reached = (report: ReportV1 | null) =>
  (report?.mutants ?? []).filter(
    (m) => m.file === "pkg/calc.py" && m.status !== "equivalent" && m.status !== "ignored",
  );

describe.skipIf(SKIP)("review B2: the five pytest skip routes through the engine", () => {
  beforeEach(() => {
    if (PYTHON === undefined) {
      throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
    }
  });

  it.each(Object.keys(ROUTES))(
    "%s under a mutant: every mutant it reaches is survived, and a hollow suite is not PASS",
    async (route) => {
      const repo = pyFixture(
        repos,
        { "pkg/calc.py": SOURCE, "tests/test_calc.py": testFile(route, `r != ${HONEST}`) },
        CALM_BASE,
      );
      const run = await wf(repo, "--python", PYTHON as string);
      const report = run.report as ReportV1;
      expect(report, run.stderr).not.toBeNull();
      const mutants = reached(report);
      expect(mutants.length, run.stderr).toBeGreaterThan(0);
      for (const m of mutants) {
        expect(m.status, `${m.operator} ${m.replacement}: ${m.statusReason}`).toBe("survived");
      }
      // Every mutant survives: a weak test, so the gate fails, never passes.
      expect(report.summary.verdict, run.stderr).not.toBe("pass");
      expect(run.code, JSON.stringify(report.summary)).toBe(1);
      // The canaries do not trigger the skip (r is still the honest tuple), so they ran and passed.
      expect(report.run.canaries.passed).toBe(report.run.canaries.count);
    },
    180_000,
  );

  it.each(Object.keys(ROUTES))(
    "%s under a canary: a canary run whose only test skipped fails the run with WF-E312",
    async (route) => {
      // The test skips whenever calc.py's code is not the original one: under every mutant and
      // under every canary edit. Nothing it checks runs outside the baseline.
      const pristine = JSON.stringify(SOURCE.trimEnd());
      const repo = pyFixture(
        repos,
        {
          "pkg/calc.py": SOURCE,
          "tests/test_calc.py": testFile(route, `_code() != ${pristine}`, CODE_OF),
        },
        CALM_BASE,
      );
      const run = await wf(repo, "--python", PYTHON as string);
      const report = run.report;
      expect(report?.summary.verdict ?? "error", run.stderr).not.toBe("pass");
      const c = report?.run.canaries ?? { count: 0, passed: 0 };
      expect(
        c.passed,
        `${c.passed} of ${c.count} canaries counted as passed though their test skipped; verdict ${report?.summary.verdict} ${report?.summary.error?.code ?? ""}`,
      ).toBe(0);
      // PE-59 and P7-20: a canary passes only when at least one of its tests passed, so the run
      // stops as tests that react to the harness, never as an either/or.
      expect(report?.summary.error?.code, JSON.stringify(report?.summary)).toBe("WF-E312");
      expect(report?.summary.verdict).toBe("error");
      expect(run.code).toBe(3);
    },
    180_000,
  );
});

describe.skipIf(SKIP)("P4-R8 as runPyAttempt reads it, through the engine", () => {
  beforeEach(() => {
    if (PYTHON === undefined) {
      throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
    }
  });

  it("a module that raises at import under the mutant is killed/load-error", async () => {
    const source = [
      "LIMIT = 10",
      "if LIMIT > 5:",
      "    READY = True",
      "else:",
      '    raise RuntimeError("bad config")',
      "",
      "",
      "def total(n):",
      "    return n + 5",
      "",
    ].join("\n");
    const test = "from pkg import calc\n\n\ndef test_total():\n    assert calc.total(1) == 6\n";
    const repo = pyFixture(repos, { "pkg/calc.py": source, "tests/test_calc.py": test }, CALM_BASE);
    const run = await wf(repo, "--python", PYTHON as string);
    const report = run.report as ReportV1;
    expect(report, run.stderr).not.toBeNull();
    const line2 = reached(report).filter((m) => m.line === 2);
    const raising = line2.filter((m) => m.statusReason === "load-error");
    expect(
      raising.length,
      line2.map((m) => `${m.operator} ${m.replacement}: ${m.status}/${m.statusReason}`).join("; "),
    ).toBeGreaterThan(0);
    for (const m of raising) {
      expect(m.status).toBe("killed");
      expect(m.killedBy).toMatch(/::<load>$/);
    }
  }, 180_000);

  it("a process that dies after the module loaded is killed/crash", async () => {
    const source = [
      "import os",
      "",
      "",
      "def total(n):",
      "    if n > 100:",
      "        os._exit(3)",
      "    return n + 5",
      "",
    ].join("\n");
    const test = "from pkg import calc\n\n\ndef test_total():\n    assert calc.total(1) == 6\n";
    const repo = pyFixture(repos, { "pkg/calc.py": source, "tests/test_calc.py": test }, CALM_BASE);
    const run = await wf(repo, "--python", PYTHON as string);
    const report = run.report as ReportV1;
    expect(report, run.stderr).not.toBeNull();
    const line5 = reached(report).filter((m) => m.line === 5);
    const crashed = line5.filter((m) => m.statusReason === "crash");
    expect(
      crashed.length,
      line5.map((m) => `${m.operator} ${m.replacement}: ${m.status}/${m.statusReason}`).join("; "),
    ).toBeGreaterThan(0);
    for (const m of crashed) {
      expect(m.status).toBe("killed");
      expect(m.killedBy).toBe("<crash:exit 3>");
    }
  }, 180_000);
});

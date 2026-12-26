/**
 * pytest sessions that end half-way, each row through the real engine and a real pytest
 * (coordinator, 2026-12-25; PE-58). The rule is classifyRun's, as for vitest and jest:
 * - exit 0 with an expected test missing is `inconsistent`, never `survived`;
 * - a non-zero exit after passed tests is a crash, and a kill once its serial re-run agrees;
 * - no test in the results is `no-tests-ran`, whatever the exit.
 * These breaks have no result; each one would make the verdict worse, so the report counts it as
 * missed and says why (PE-62).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { CALM_CONFIG, createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { PYTHON, requirePython, SKIP_PY } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const CAP = "def cap(a, m):\n    if a > m:\n        return m\n    return a\n";
const TOUCH = "def test_first():\n    cap(5, 3)\n    cap(2, 3)\n";

async function check(tests: string, conftest = "") {
  const repo: FixtureRepo = createFixtureRepo({
    base: {
      ...CALM_CONFIG,
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      ".gitignore": ".venv\n__pycache__/\n",
      "pkg/__init__.py": "",
      "pkg/cap.py": "def cap(a, m):\n    return min(a, m)\n",
      "tests/test_cap.py": `import pytest\n\nfrom pkg.cap import cap\n\n\n${tests}`,
      ...(conftest === "" ? {} : { "conftest.py": conftest }),
    },
    head: { "pkg/cap.py": CAP },
  });
  cleanups.push(repo.cleanup);
  const run = await runAsync(
    ["main...feature", "--format", "json", "--python", PYTHON as string],
    repo.dir,
    { PATH: process.env["PATH"], HOME: repo.home },
  );
  expect(run.stdout.trim().startsWith("{"), run.stderr).toBe(true);
  const report = JSON.parse(run.stdout) as ReportV1;
  // `return m` broken: cap(5, 3) is no longer 3, which is when these sessions stop.
  const stopped = report.mutants
    .filter((m) => m.line === 3)
    .map((m) => `${m.status}/${m.statusReason ?? "-"}`);
  return { report, code: run.code, stopped, error: report.summary.error?.code ?? null };
}

const STOP = (code: number) => `pytest.exit("stopped here", returncode=${code})`;
const HALF = (code: number) =>
  `${TOUCH}\n\ndef test_second():\n    if cap(5, 3) != 3:\n        ${STOP(code)}\n    assert cap(2, 3) == 2\n`;

describe.skipIf(SKIP_PY)("a pytest session that ends early under a mutant", () => {
  beforeEach(requirePython);

  it("exit 0, an expected test missing: inconsistent, never survived", async () => {
    const run = await check(HALF(0));
    expect(run.stopped.length).toBeGreaterThan(0);
    expect(new Set(run.stopped)).toEqual(new Set(["survived/counted-as-missed: inconsistent"]));
  }, 240_000);

  it("a parametrised id built from the changed code: inconsistent, and counted against the change", async () => {
    // Under `return m` broken the id is no longer `three-3`: that test is missing, the rest pass.
    const run = await check(
      `${TOUCH}\n\n@pytest.mark.parametrize("v", [cap(5, 3)], ids=lambda v: f"three-{v}")\ndef test_named(v):\n    cap(5, 3)\n    assert cap(2, 3) == 2\n`,
    );
    expect(run.stopped.length).toBeGreaterThan(0);
    expect(new Set(run.stopped)).toEqual(new Set(["survived/counted-as-missed: inconsistent"]));
    expect(run.report.summary).toMatchObject({ verdict: "warn", caught: 1, scored: 3 });
  }, 240_000);

  it.each([1, 2, 3, 4, 5])(
    "exit %i after a passed test: a crash, confirmed alone",
    async (code) => {
      const run = await check(HALF(code));
      expect(run.error).toBeNull();
      expect(run.stopped.length).toBeGreaterThan(0);
      expect(new Set(run.stopped)).toEqual(new Set(["killed/crash"]));
    },
    240_000,
  );

  it.each([0, 2, 3, 5])(
    "exit %i with no test in the results: no tests ran",
    async (code) => {
      const run = await check(
        `${TOUCH}\n\ndef test_second():\n    assert cap(2, 3) == 2\n`,
        `import pytest\n\nfrom pkg.cap import cap\n\n\ndef pytest_collection_finish(session):\n    if cap(5, 3) != 3:\n        ${STOP(code)}\n`,
      );
      expect(run.stopped.length).toBeGreaterThan(0);
      expect(new Set(run.stopped)).toEqual(new Set(["survived/counted-as-missed: no-tests-ran"]));
    },
    240_000,
  );

  it("every test passed and the session fails afterwards: a crash", async () => {
    const run = await check(
      `${TOUCH}\n\ndef test_second():\n    assert cap(2, 3) == 2\n`,
      "from pkg.cap import cap\n\n\ndef pytest_sessionfinish(session):\n    if cap(5, 3) != 3:\n        session.exitstatus = 3\n",
    );
    expect(run.stopped.length).toBeGreaterThan(0);
    expect(new Set(run.stopped)).toEqual(new Set(["killed/crash"]));
  }, 240_000);
});

describe.skipIf(SKIP_PY)("a suite that ends every session half-way after the baseline", () => {
  beforeEach(requirePython);

  it.each([0, 3])(
    "exit %i: no canary gets through and there is no PASS",
    async (code) => {
      // Outside every sandbox, so the reset between runs does not clear it.
      const marks = mkdtempSync(join(tmpdir(), "wf-half-"));
      cleanups.push(() => rmSync(marks, { recursive: true, force: true }));
      const tests = `import os\nimport uuid\n\nMARKS = ${JSON.stringify(marks)}\n\n\n${TOUCH}\n\ndef test_second():\n    open(os.path.join(MARKS, uuid.uuid4().hex), "w").close()\n    if len(os.listdir(MARKS)) > 2:\n        ${STOP(code)}\n    assert cap(5, 3) == 3\n    assert cap(2, 3) == 2\n`;
      const run = await check(tests);
      expect(run.error, JSON.stringify(run.report.summary).slice(0, 600)).toBe("WF-E312");
      expect(run.report.run.canaries.passed).toBe(0);
      expect(run.report.summary.verdict).not.toBe("pass");
      expect(run.code).toBe(3);
    },
    240_000,
  );
});

/**
 * WF-W212 (PE-24) only when a test process ran with the real HOME (TC-SCP-021 found it given for a
 * run that never started a test). The fact used is the count of test processes the run started,
 * not a list of error codes:
 *
 * - no runner (WF-E303) and a Python without pytest (WF-E305): no WF-W212 on stderr or in the report;
 * - a red baseline (WF-E306): the tests did run, so WF-W212 is there;
 * - the hook: a Stop that stopped before any test shows no WF-W212 and does not use up the
 *   once-per-session notice, so the first Stop that runs tests still shows it.
 */
import { symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { hookRepo, readHookState, readLastReport, type Stop, stop } from "../harness/hook.ts";
import { CALC, PYTHON } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

/** Under CI a missing pytest interpreter is a failure, never a skip (QA, C13). */
const SKIP_PY = PYTHON === undefined && process.env["CI"] === undefined;

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC = "export function f(a: number): number {\n  return a + 1;\n}\n";
const TEST =
  'import { expect, it } from "vitest";\nimport { f } from "../src/a.ts";\nit("f", () => {\n  expect(f(1)).toBe(2);\n});\n';
const RED =
  'import { expect, it } from "vitest";\nimport { f } from "../src/a.ts";\nit("red", () => {\n  expect(f(1)).toBe(99);\n});\n';

const BASE = {
  "package.json": PKG,
  "src/a.ts": "export function f(a: number): number {\n  return a;\n}\n",
  "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
};

function withRunner(r: FixtureRepo): FixtureRepo {
  if (!linkDeps(r, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(r.dir, "node_modules"));
  }
  return r;
}

const env = (r: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: r.home });

async function cli(r: FixtureRepo, ...args: string[]) {
  const run = await runAsync(["main...feature", "--format", "json", ...args], r.dir, env(r));
  const report = JSON.parse(run.stdout) as ReportV1;
  return { ...run, report, codes: report.notices.map((n) => n.code) };
}

const said = (result: Stop) =>
  [
    result.decision.action === "block" ? result.decision.reason : "",
    ...result.decision.notices,
  ].join("\n");

describe("WF-W212 only when a test process ran with the real HOME", () => {
  it("no runner (WF-E303): no WF-W212 on stderr or in the report", async () => {
    const r = createFixtureRepo({ base: BASE, head: { "src/a.ts": SRC, "test/a.test.ts": TEST } });
    repos.push(r);
    const run = await cli(r);
    expect(run.code).toBe(3);
    expect(run.report.summary.error?.code).toBe("WF-E303");
    expect(run.stderr).not.toContain("WF-W212");
    expect(run.codes).not.toContain("WF-W212");
  }, 120_000);

  it.skipIf(SKIP_PY)(
    "a Python without pytest (WF-E305): no WF-W212 on stderr or in the report",
    async () => {
      if (PYTHON === undefined) {
        throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
      }
      const r = createFixtureRepo({
        base: { "pkg/__init__.py": "", "pkg/calc.py": "def grade(points):\n    return 0\n" },
        head: { "pkg/calc.py": CALC },
      });
      repos.push(r);
      const stub = join(r.home, "python-no-pytest");
      writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} -I -S "$@"\n`, {
        mode: 0o755,
      });
      const run = await cli(r, "--python", stub);
      expect(run.code).toBe(3);
      expect(run.stderr).toMatch(/WF-E30[45]/);
      expect(run.stderr).not.toContain("WF-W212");
      expect(run.codes).not.toContain("WF-W212");
    },
    120_000,
  );

  it("a red baseline (WF-E306): the tests ran, so WF-W212 is there; --isolate-home drops it", async () => {
    const r = withRunner(
      createFixtureRepo({ base: BASE, head: { "src/a.ts": SRC, "test/a.test.ts": RED } }),
    );
    repos.push(r);
    const run = await cli(r);
    expect(run.report.summary.error?.code).toBe("WF-E306");
    expect(run.codes).toContain("WF-W212");
    expect(run.stderr).toContain("WF-W212");
    const isolated = await cli(r, "--isolate-home");
    expect(isolated.codes).not.toContain("WF-W212");
    expect(isolated.stderr).not.toContain("WF-W212");
  }, 180_000);

  it("the hook: a Stop before any test shows no WF-W212 and keeps the notice for the first real run", async () => {
    const r = hookRepo({ base: BASE, worktree: { "src/a.ts": SRC, "test/a.test.ts": TEST } });
    repos.push(r);
    const before = await stop(r);
    expect(readLastReport(r).summary.error?.code).toBe("WF-E303");
    expect(said(before)).not.toContain("WF-W212");
    expect(readHookState(r).sessions["claude:s-1"]?.homeNoticed).not.toBe(true);
    // The runner appears and the change moves on: this Stop runs tests with the real HOME.
    withRunner(r);
    writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("a + 1", "a + 2"));
    writeFileSync(join(r.dir, "test/a.test.ts"), TEST.replace("toBe(2)", "toBe(3)"));
    const ran = await stop(r);
    expect(ran.engineLoads).toBe(1);
    expect(readLastReport(r).summary.scored).toBeGreaterThan(0);
    expect(said(ran)).toContain("WF-W212");
    expect(readHookState(r).sessions["claude:s-1"]?.homeNoticed).toBe(true);
  }, 300_000);
});

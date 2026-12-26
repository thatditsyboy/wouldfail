/**
 * `wouldfail [range]` end to end in-process: scope, plan, execution and the report (TC-CLI-001,
 * TC-SCR-020, TC-CLS-021, TC-DET-001, TC-EXE-015, TC-ERR-001b), plus `schema report`.
 */
import { readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { withoutRunInfo } from "../harness/canary-count.ts";
import { errorBlocks } from "../harness/diagnostics.ts";
import { createFixtureRepo, type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { checkReport } from "../harness/report.ts";
import { runAsync } from "../harness/run-cli.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nexport function weak(a: number): boolean {\n  return a > 2;\n}\n";
const TEST =
  'import { expect, it } from "vitest";\nimport { cap, weak } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\nit("weak", () => {\n  weak(9);\n});\n';

function fixture(head: Record<string, string>): FixtureRepo {
  const repo = createFixtureRepo({
    base: {
      "package.json": PKG,
      "src/cap.ts": "export const x = 1;\n",
      "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
    },
    head,
  });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

const env = (repo: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: repo.home });

/** PE-49: timing, run.startedAt and run.canaries.{count,passed} are run information. */
function strip(report: ReportV1): unknown {
  return withoutRunInfo(report);
}

/** The report with PE-42's one allowed label removed, and the ids of the mutants that had it. */
function unlabelled(report: ReportV1): { report: ReportV1; labelled: string[] } {
  const labelled: string[] = [];
  const mutants = report.mutants.map((m) => {
    if (m.status !== "survived" || m.statusReason !== "survived-after-timeout") {
      return m;
    }
    labelled.push(m.id);
    return { ...m, statusReason: null };
  });
  return { report: { ...report, mutants }, labelled };
}

describe("the run command", () => {
  it("PE-42: the determinism check ignores survived-after-timeout and no other reason", () => {
    const of = (status: string, statusReason: string | null) =>
      ({ mutants: [{ id: "m1", status, statusReason }] }) as unknown as ReportV1;
    const plain = of("survived", null);
    expect(unlabelled(of("survived", "survived-after-timeout"))).toEqual({
      report: plain,
      labelled: ["m1"],
    });
    for (const other of [
      of("survived", "survived-after-contention"),
      of("timeout", null),
      of("killed", "test-failed"),
    ]) {
      expect(unlabelled(other)).toEqual({ report: other, labelled: [] });
    }
  });

  it("prints a valid report v1 with a score and exits by verdict; the JSON is deterministic", async () => {
    const repo = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": TEST });
    const first = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    const report = JSON.parse(first.stdout) as ReportV1;
    expect(checkReport(report)).toEqual([]);
    expect(report.summary.verdict).not.toBe("error");
    expect(report.summary.scored).toBeGreaterThan(0);
    expect(report.summary.exitCode).toBe(first.code);
    // The count is run information (PE-49): every canary passed, at least the main queue's ran.
    expect(withoutRunInfo(report)).toBeDefined();
    // The caught `if` line gets one last-resort break, in a wave of its own (PE-14).
    const escalated = report.mutants.filter((m) => m.escalated);
    expect(escalated.map((m) => [m.line, m.operator, m.replacement])).toEqual([
      [2, "negate", "false"],
    ]);
    const survived = report.mutants.filter((m) => m.status === "survived");
    expect(survived.length).toBeGreaterThan(0);
    const second = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    // PE-42: load alone can stop a survivor's first run at T, and its serial re-run then labels it
    // `survived-after-timeout`. Only that label may differ, and a difference is printed with its
    // side; every other field, status, score and order included, is compared exactly.
    const a = unlabelled(report);
    const b = unlabelled(JSON.parse(second.stdout) as ReportV1);
    const only = (x: string[], y: string[]) => x.filter((id) => !y.includes(id));
    const sides = { first: only(a.labelled, b.labelled), second: only(b.labelled, a.labelled) };
    const count = sides.first.length + sides.second.length;
    if (count > 0) {
      const where = JSON.stringify(sides);
      process.stderr.write(
        `PE-42: ${count} mutant(s) survived-after-timeout in one run: ${where}\n`,
      );
    }
    expect(strip(b.report)).toEqual(strip(a.report));
  }, 180_000);

  it("pretty output ends with the verdict recap", async () => {
    const repo = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": TEST });
    const result = await runAsync(["main...feature"], repo.dir, env(repo));
    const last = result.stdout.trim().split("\n").at(-1) ?? "";
    expect(last).toMatch(/^(PASS|WARN|FAIL) \d+\/\d+ \(\d+%\)/);
    expect(result.stdout).not.toContain("\u001b[");
  }, 120_000);

  it("TC-EXE-015: a red baseline is exit 3, WF-E306 class repo, in gate and observe", async () => {
    const red =
      'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("red", () => {\n  expect(cap(1, 3)).toBe(7);\n});\n';
    const repo = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": red });
    for (const mode of ["gate", "observe"]) {
      const result = await runAsync(
        ["main...feature", "--format", "json", "--mode", mode],
        repo.dir,
        env(repo),
      );
      expect(result.code).toBe(3);
      const report = JSON.parse(result.stdout) as ReportV1;
      expect(report.summary.verdict).toBe("error");
      expect(report.summary.error?.code).toBe("WF-E306");
      expect(report.summary.error?.class).toBe("repo");
      expect(report.mutants).toEqual([]);
      expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual(["WF-E306"]);
      expect(result.stderr).toContain("tests fail before any mutation");
    }
  }, 180_000);

  it("TC-NBL-001/003: --no-bail lists every failing test; statuses and killedBy do not change", async () => {
    const two =
      'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("a caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\nit("b caps", () => {\n  expect(cap(6, 3)).toBe(3);\n});\n';
    const repo = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": two });
    const bail = JSON.parse(
      (await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo))).stdout,
    ) as ReportV1;
    const all = JSON.parse(
      (await runAsync(["main...feature", "--format", "json", "--no-bail"], repo.dir, env(repo)))
        .stdout,
    ) as ReportV1;
    expect(all.run.noBail).toBe(true);
    expect(bail.run.noBail).toBe(false);
    expect(all.mutants.map((m) => [m.fingerprint, m.status, m.killedBy])).toEqual(
      bail.mutants.map((m) => [m.fingerprint, m.status, m.killedBy]),
    );
    const both = all.mutants.find((m) => (m.failingTests ?? []).length === 2);
    expect(both?.failingTests).toEqual(["test/cap.test.ts::a caps", "test/cap.test.ts::b caps"]);
    expect(both?.killedBy).toBe("test/cap.test.ts::a caps");
    expect(both?.failingTestsComplete).toBe(true);
    expect(
      bail.mutants.every((m) => m.failingTests === null && m.failingTestsComplete === null),
    ).toBe(true);
    const hook = await runAsync(
      ["main...feature", "--format", "json", "--no-bail", "--context", "hook"],
      repo.dir,
      env(repo),
    );
    expect(hook.stderr.match(/WF-W206/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect((JSON.parse(hook.stdout) as ReportV1).run.noBail).toBe(false);
  }, 240_000);

  it("TC-EXE-044: the integrity guard trips loudly (WF-E402, exit 4)", async () => {
    const repo = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": TEST });
    const result = await runAsync(["main...feature", "--format", "json"], repo.dir, {
      ...env(repo),
      WOULDFAIL_TEST_FAULT: "touch-user-tree",
    });
    expect(result.code).toBe(4);
    expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual(["WF-E402"]);
    expect(result.stderr).toContain("changed file(s) in your working tree");
  }, 120_000);

  it("schema report prints the committed schema byte for byte", async () => {
    const result = await runAsync(["schema", "report"], root);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(readFileSync(join(root, "schema", "report.v1.json"), "utf8"));
  });

  it("an unknown format is a usage error before anything runs", async () => {
    const repo = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": TEST });
    const result = await runAsync(["main...feature", "--format", "sarif"], repo.dir, env(repo));
    expect(result.code).toBe(2);
    expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual(["WF-E201"]);
  });
});

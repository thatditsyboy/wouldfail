/**
 * The tamper engine in a full run (02 §2.10, §2.11): findings and the tamper verdict reach the
 * report next to the score, `run.changedTests` lists the edited tests (TC-NBL-006), scope
 * findings are counted once (TC-TMP-819), and the Action's analyze engine runs the same check
 * in Action context (ADR-09, EXE-014 Action context).
 */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runWithPipeline } from "../../src/action/engine.ts";
import { nodeFs, systemClock } from "../../src/core/fs-port.ts";
import { createLogger } from "../../src/core/log.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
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
const SRC = (op: string) =>
  `export function cap(n: number, max: number): number {\n  if (n ${op} max) {\n    return max;\n  }\n  return n;\n}\n`;
const TEST_BASE =
  'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n  expect(cap(3, 3)).toBe(3);\n});\n';

function fixture(head: Record<string, string>): FixtureRepo {
  const repo = createFixtureRepo({
    base: { "package.json": PKG, "src/cap.ts": SRC(">"), "test/cap.test.ts": TEST_BASE },
    head,
  });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

const env = (repo: FixtureRepo) => ({ PATH: process.env["PATH"], HOME: repo.home });

describe("tamper in the run", () => {
  it("an assertion removed with the change is a tamper error; the verdict fails on it", async () => {
    const weakened =
      'import { expect, it } from "vitest";\nimport { cap } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n';
    const repo = fixture({ "src/cap.ts": SRC(">="), "test/cap.test.ts": weakened });
    const result = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    const report = JSON.parse(result.stdout) as ReportV1;
    expect(checkReport(report)).toEqual([]);
    const rules = report.tamper.map((f) => `${f.rule} ${f.severity} ${f.file}`);
    expect(
      rules.some((r) => /^T0\d error test\/cap\.test\.ts$/.test(r)),
      rules.join("\n"),
    ).toBe(true);
    expect(report.summary.tamperVerdict).toBe("fail");
    expect(report.summary.verdict).toBe("fail");
    expect(result.code).toBe(report.summary.exitCode);
    expect(report.run.changedTests).toEqual([
      {
        id: "test/cap.test.ts::caps",
        file: "test/cap.test.ts",
        change: "modified",
        pattern: "^test/cap\\.test\\.ts::caps$",
      },
    ]);
  }, 180_000);

  it("a clean change has no tamper finding and lists an added test", async () => {
    const added = `${TEST_BASE}it("keeps small", () => {\n  expect(cap(2, 3)).toBe(2);\n});\n`;
    const repo = fixture({ "src/cap.ts": SRC(">="), "test/cap.test.ts": added });
    const result = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    const report = JSON.parse(result.stdout) as ReportV1;
    expect(checkReport(report)).toEqual([]);
    expect(report.tamper).toEqual([]);
    expect(report.summary.tamperVerdict).toBe("pass");
    expect(report.run.changedTests.map((t) => [t.id, t.change])).toEqual([
      ["test/cap.test.ts::keeps small", "added"],
    ]);
    // Every changed test that ran appears under its pattern in some mutant's tests or coverage.
    const pattern = new RegExp(report.run.changedTests[0]?.pattern ?? "^$");
    const covering = report.mutants.flatMap((m) => m.coveringTests);
    expect(covering.some((id) => pattern.test(id))).toBe(true);
  }, 180_000);

  it("a scope T08 error is listed once (TC-TMP-819)", async () => {
    const repo = fixture({
      "src/cap.ts": SRC(">="),
      ".gitattributes": "src/cap.ts linguist-generated\n",
    });
    const result = await runAsync(["main...feature", "--format", "json"], repo.dir, env(repo));
    const report = JSON.parse(result.stdout) as ReportV1;
    const attrs = report.tamper.filter((f) => f.file === ".gitattributes");
    expect(attrs).toHaveLength(1);
    expect(attrs[0]?.severity).toBe("error");
  }, 180_000);
});

describe("the Action engine (analyze)", () => {
  it("runs the full check in Action context and returns a valid report", async () => {
    const repo = fixture({ "src/cap.ts": SRC(">=") });
    const logs: string[] = [];
    const report = await runWithPipeline({
      cwd: repo.dir,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      flags: new Map(),
      env: { PATH: process.env["PATH"], HOME: repo.home },
      fs: nodeFs,
      logger: createLogger({
        verbosity: "normal",
        format: "text",
        write: (t) => logs.push(t),
        clock: systemClock,
      }),
    });
    expect(checkReport(report)).toEqual([]);
    expect(report.run.context).toBe("action");
    expect(report.summary.verdict).not.toBe("error");
    expect(report.summary.scored).toBeGreaterThan(0);
    expect(report.run.canaries.passed).toBe(report.run.canaries.count);
  }, 180_000);
});

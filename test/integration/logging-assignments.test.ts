/**
 * TC-MUT-099 through the CLI: a value assigned inside a logging call gets its breaks, and ordinary
 * logging beside it stays skipped, with the reason. A dry run plans and starts no test.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
  repos = [];
});

const source = (log: string) => `export function f(a, b) {\n  let x = b;\n${log}  return [x];\n}\n`;

async function plan(log: string) {
  const repo = createFixtureRepo({
    base: { "package.json": '{"type":"module"}', "src/f.js": source("") },
    head: { "src/f.js": source(`  ${log}\n`) },
  });
  repos.push(repo);
  const env = { PATH: process.env["PATH"], HOME: repo.home };
  const argv = ["main...feature", "--dry-run", "--format", "json"];
  const run = await runAsync(argv, repo.dir, env);
  expect(run.code, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as ReportV1;
}

describe("TC-MUT-099, wf --dry-run --format json", () => {
  it("console.log(x = a + 1): the stored value is broken, on that line", async () => {
    const report = await plan("console.log(x = a + 1);");
    const lines = report.mutants.map((m) => [m.line, m.lineText.mutated.trim()]).sort();
    expect(lines).toEqual([
      [3, "console.log(x = a + 2);"],
      [3, "console.log(x = a - 1);"],
    ]);
    expect(report.files.find((f) => f.path === "src/f.js")?.skippedLines).toEqual([]);
  });

  it('clean twin, console.log("t", a + b): no break, and the line is listed as logging', async () => {
    const report = await plan('console.log("t", a + b);');
    expect(report.mutants).toEqual([]);
    expect(report.files.find((f) => f.path === "src/f.js")?.skippedLines).toEqual([
      { line: 3, reason: "logging" },
    ]);
  });
});

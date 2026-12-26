/**
 * TC-EXE-058 for vitest and jest: a pool that ends early still runs every canary it planned, the
 * last ones included, and a run whose canaries fall short is WF-E307, never a score. The pool ends
 * early because the deadline is near, because other workers finish the last mutants, or because
 * --max-mutants cut it. The pytest cells are in py-canary-runs.test.ts.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  checkEndWaves,
  checkPoolSizes,
  expectedCanaries,
  type PhaseEvent,
  workersFrom,
} from "../harness/canary-count.ts";
import { createFixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

type Runner = "vitest" | "jest";
const DEPS = { vitest: "vitest@4.1.12", jest: "jest@29.7.0" } as const;
const N = 5;
const NAMES = Array.from({ length: N }, (_, i) => `f${i}`).join(", ");

/** Five functions of three broken lines each, every line reached by the tests below. */
const source = (runner: Runner, change: boolean) =>
  Array.from({ length: N }, (_, i) =>
    change
      ? `function f${i}(a, b) {\n  if (a > ${i}) return a * 2 + b;\n  const c = a - b;\n  return c + 1;\n}\n`
      : `function f${i}() { return 0; }\n`,
  ).join("") + (runner === "jest" ? `module.exports = { ${NAMES} };\n` : `export { ${NAMES} };\n`);

/** Calls everything; `before` runs first. `strict` also checks every answer. */
const testFile = (runner: Runner, before: string, strict: boolean) => {
  const head =
    runner === "jest"
      ? `const fs = require("node:fs");\nconst calc = require("../src/calc.js");\n`
      : `import * as fs from "node:fs";\nimport { expect, it } from "vitest";\nimport * as calc from "../src/calc.js";\n`;
  return `${head}const pause = (ms) => new Promise((done) => setTimeout(done, ms));
it("calc", async () => {
  ${before}
  for (let i = 0; i < ${N}; i++) {
    const f = calc["f" + i];
    const seen = [f(i, 1), f(i + 1, 1), f(i + 2, 3)];
    ${strict ? "expect(seen).toEqual([i, 2 * (i + 1) + 1, 2 * (i + 2) + 3]);" : ""}
  }
}, 120_000);
`;
};

interface Run {
  readonly report: ReportV1;
  readonly events: PhaseEvent[];
  readonly code: number;
  readonly stderr: string;
}

async function check(runner: Runner, test: string, config: object, args: string[]): Promise<Run> {
  const pkg = { devDependencies: { [runner]: "*" } };
  const repo = createFixtureRepo({
    base: {
      "package.json": JSON.stringify(runner === "vitest" ? { type: "module", ...pkg } : pkg),
      "wouldfail.config.json": JSON.stringify({ maxMutantsPerLine: 8, ...config }),
      "src/calc.js": source(runner, false),
      "test/base.test.js": `${runner === "vitest" ? 'import { it } from "vitest";\n' : ""}it("x", () => {});\n`,
    },
    head: { "src/calc.js": source(runner, true), "test/calc.test.js": test },
  });
  cleanups.push(repo.cleanup);
  if (!linkDeps(repo, DEPS[runner])) {
    throw new Error(`needs test/.deps/${DEPS[runner]}: run \`node scripts/test-deps.mjs\``);
  }
  const env = { PATH: process.env["PATH"], HOME: repo.home };
  const argv = ["main...feature", "--format", "json", "--debug", "--log-format", "json"];
  const run = await runAsync([...argv, "--concurrency", "2", ...args], repo.dir, env);
  const events = run.stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as PhaseEvent)
    .filter((e) => e["event"] === "phase.done");
  return { report: JSON.parse(run.stdout) as ReportV1, events, code: run.code, stderr: run.stderr };
}

const statuses = (run: Run) => run.report.mutants.map((m) => m.status);

/** How many canaries the rule plans for this run's queues. */
function planned({ report, events }: Run): number {
  // The logged pool sizes must match the breaks that entered a pool by the report.
  checkPoolSizes(events, report.mutants);
  checkEndWaves(events, workersFrom(events) ?? 2);
  const wave = report.mutants.filter((m) => m.escalated && m.status !== "not-run").length;
  const main = report.mutants.filter((m) => !m.escalated).length;
  return expectedCanaries({ main, waves: [wave], workers: workersFrom(events) ?? 2, events });
}

/**
 * The rule under test. Either every planned canary ran and passed, or the run says it could not
 * be measured (WF-E307, exit 3, a null score). There are two ways to that: canaries that fell
 * short, which lists no mutants, and at least half the mutants not run, which does list them.
 */
function expectCanariesOrNoVerdict(run: Run): void {
  const { canaries } = run.report.run;
  const { error, verdict, score } = run.report.summary;
  const all = statuses(run);
  const left = all.filter((s) => s === "not-run").length;
  // Printed under the test's name, so a log shows which of the three it was.
  process.stdout.write(
    `outcome: ${error?.code ?? "measured"}, ${verdict}, score ${score}, ${left} of ${all.length} not run, canaries ${canaries.passed} of ${canaries.count}\n`,
  );
  if (error !== null) {
    expect({ code: error.code, verdict, exit: run.code }).toEqual({
      code: "WF-E307",
      verdict: "error",
      exit: 3,
    });
    // Soft, so that the rest is still checked.
    expect.soft(score, "a run that was not measured has a score").toBeNull();
  }
  if (error !== null && all.length === 0) {
    return;
  }
  const count = planned(run);
  expect(canaries, run.stderr.slice(-800)).toEqual({ count, passed: count });
  if (error !== null) {
    expect(left * 2).toBeGreaterThanOrEqual(run.report.mutants.filter((m) => !m.escalated).length);
  }
}

describe.each(["vitest", "jest"] as const)("TC-EXE-058, %s", (runner) => {
  it("control: nothing cuts the pool, every planned canary runs, and the suite passes", async () => {
    const run = await check(
      runner,
      testFile(runner, "", true),
      { minTimeout: 30, budget: 600 },
      [],
    );
    expect(run.report.summary, run.stderr.slice(-800)).toMatchObject({
      verdict: "pass",
      error: null,
    });
    expect(statuses(run)).not.toContain("not-run");
    const count = planned(run);
    expect(count).toBeGreaterThanOrEqual(4);
    expect(run.report.run.canaries).toEqual({ count, passed: count });
  }, 600_000);

  it("the deadline is near: mutants are left out, canaries are not", async () => {
    // With too little time at least half the mutants stay out, which is WF-E307; with too much,
    // none do. What lies between depends on the machine, so the budget is searched for.
    const test = testFile(runner, "await pause(4000);", false);
    let low = 40;
    let high = 160;
    let found = false;
    for (let tries = 0; tries < 6 && !found; tries++) {
      const budget = tries === 0 ? 70 : Math.round((low + high) / 2);
      const run = await check(runner, test, { minTimeout: 10, budget }, []);
      process.stdout.write(`budget ${budget}, `);
      expectCanariesOrNoVerdict(run);
      expect(run.report.summary.verdict).not.toBe("pass");
      if (run.report.summary.error !== null) {
        low = budget;
      } else if (statuses(run).includes("not-run")) {
        found = true;
        expect(run.report.summary.score).not.toBeNull();
      } else {
        high = budget;
      }
    }
    expect(found, "no budget gave a score with mutants left out").toBe(true);
  }, 900_000);

  it("other workers finish the last mutants while one is slow", async () => {
    const slow = `if (calc.f${N - 1}(${N}, 0) !== ${2 * N}) await pause(8000);`;
    const test = testFile(runner, slow, false);
    const run = await check(runner, test, { minTimeout: 20, budget: 600 }, []);
    expect(statuses(run), run.stderr.slice(-800)).not.toContain("not-run");
    // The slow break did run, and long after the others were done.
    expect(Math.max(...Object.values(run.report.timing.perMutantMs))).toBeGreaterThan(8000);
    expectCanariesOrNoVerdict(run);
    expect(run.report.summary.verdict).not.toBe("pass");
  }, 600_000);

  it("a --max-mutants cut: the smaller pool has all its canaries", async () => {
    const config = { minTimeout: 30, budget: 600 };
    const run = await check(runner, testFile(runner, "", false), config, ["--max-mutants", "12"]);
    expect(run.report.mutants.filter((m) => !m.escalated)).toHaveLength(12);
    expect(run.report.run.candidates).toBeGreaterThan(12);
    expectCanariesOrNoVerdict(run);
    expect(run.report.summary.verdict).not.toBe("pass");
  }, 600_000);

  it("a test that turns slow after some runs: its canaries fall short, WF-E307 and no score", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "late-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, "runs");
    // Fast for the baselines and the first few runs, so the pool plans with a short run time.
    const stall = `fs.appendFileSync(${JSON.stringify(log)}, "x");
  if (fs.readFileSync(${JSON.stringify(log)}, "utf8").length > 6) await pause(100_000);`;
    const test = testFile(runner, stall, true);
    const run = await check(runner, test, { minTimeout: 60, budget: 40 }, []);
    expect(existsSync(log) && readFileSync(log, "utf8").length).toBeGreaterThan(6);
    const { canaries } = run.report.run;
    expect(canaries.passed, "some canaries never ran").toBeLessThan(canaries.count);
    expect(run.report.summary, run.stderr.slice(-800)).toMatchObject({
      verdict: "error",
      score: null,
    });
    expect(run.report.summary.error?.code).toBe("WF-E307");
    expect(run.code).toBe(3);
  }, 600_000);
});

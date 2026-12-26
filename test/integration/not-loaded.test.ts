/**
 * N-PM-3 (R-PM1, OQ-12, P3B-7): mutants that never loaded prove nothing, so a change whose mutants
 * all ended that way is WF-E321, never a pass. The tests below know the line they were written for
 * and skip the module when it reads differently. The canaries keep that line's meaning (the text
 * canary mirrors the comparison), so they pass, and every mutant ends `invalid/not-loaded`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import {
  CALM,
  createFixtureRepo,
  type FileEntry,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { ORIGIN_SETUP, readLastReport, stdoutJson, stop } from "../harness/hook.ts";
import { runAsync } from "../harness/run-cli.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
  repos = [];
});

const source = (name: string) =>
  `export function ${name}(x: number): boolean {\n  return x > 1;\n}\n`;

/** Loads `name` only while its line reads as written, or mirrored. */
const knowsItsLine = (name: string) => `import { expect, it } from "vitest";
import { textOf } from "./helpers/source.ts";
const text = textOf("${name}");
it("${name}", async () => {
  if (!/return (x > 1|1 < x);/.test(text)) {
    expect(text).not.toBe("");
    return;
  }
  const { ${name} } = await import("../src/${name}.ts");
  expect([${name}(1), ${name}(2)]).toEqual([false, true]);
});
`;

/** On the base branch already: in the changed test itself it would be a T11 finding, and FAIL. */
const HELPER = `import { readFileSync } from "node:fs";
export const textOf = (name: string) =>
  readFileSync(new URL(\`../../src/\${name}.ts\`, import.meta.url), "utf8");
`;

const strict = (name: string) => `import { expect, it } from "vitest";
import { ${name} } from "../src/${name}.ts";
it("${name}", () => {
  expect([${name}(0), ${name}(1), ${name}(2)]).toEqual([false, false, true]);
});
`;

type Tests = Record<string, (name: string) => string>;

/** A change to one file per test in `names`, each with its new test. */
function project(names: Tests, config: object = {}): FixtureRepo {
  const base: Record<string, FileEntry> = {
    "wouldfail.config.json": JSON.stringify({ ...CALM, ...config }),
    "package.json": '{"type":"module","devDependencies":{"vitest":"*"}}',
    "test/helpers/source.ts": HELPER,
    "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
  };
  const head: Record<string, FileEntry> = {};
  for (const [name, test] of Object.entries(names)) {
    base[`src/${name}.ts`] = `export const ${name} = (_x: number) => true;\n`;
    head[`src/${name}.ts`] = source(name);
    head[`test/${name}.test.ts`] = test(name);
  }
  // The hook takes its base from the remote.
  const repo = createFixtureRepo({ base, head, setup: ORIGIN_SETUP });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    throw new Error("needs test/.deps/vitest@4.1.12: run `node scripts/test-deps.mjs`");
  }
  return repo;
}

const statesOf = (report: ReportV1) =>
  report.mutants.map((m) => `${m.file}: ${m.status}/${m.statusReason}`);

async function check(names: Tests, ...args: string[]) {
  const repo = project(names);
  const env = { PATH: process.env["PATH"], HOME: repo.home };
  const run = await runAsync(["main...feature", "--format", "json", ...args], repo.dir, env);
  const report = JSON.parse(run.stdout) as ReportV1;
  return { ...run, report, states: statesOf(report) };
}

const NOT_LOADED = "src/a.ts: invalid/not-loaded";

/** What every run of the two-mutant fixture must say, wherever it runs. */
function expectNotMeasured(report: ReportV1): void {
  // The state is real: both ran, neither loaded, and the canaries did load and passed.
  expect(statesOf(report)).toEqual([NOT_LOADED, NOT_LOADED]);
  expect(report.run.canaries.count).toBeGreaterThan(0);
  expect(report.run.canaries.passed).toBe(report.run.canaries.count);
  expect(report.summary).toMatchObject({ verdict: "error", score: null });
  // Two are below WF-E309's minimum of three.
  expect(report.summary.error).toMatchObject({ code: "WF-E321", class: "repo" });
}

describe("N-PM-3: mutants that never loaded are no pass", () => {
  it.each(["cli", "hook", "action"])(
    "two of them, %s: NOT MEASURED with WF-E321",
    async (context) => {
      const run = await check({ a: knowsItsLine }, "--context", context);
      expectNotMeasured(run.report);
      expect(run.code).toBe(3);
      expect(run.report.summary.error?.message).toContain("not-loaded");
      expect(run.stderr).toContain("WF-E321");
    },
    120_000,
  );

  it("the Action's analyze step in gate mode fails, whatever fail-on-error says", async () => {
    const repo = project({ a: knowsItsLine });
    const step = stepEnv({
      event: "pull_request",
      payload: prPayload({ base: repo.baseSha, head: repo.headSha }),
      inputs: { mode: "analyze", "gate-mode": "gate", "fail-on-error": "false" },
      workspace: repo.dir,
      extra: { HOME: repo.home },
    });
    try {
      const result = await runStep(step, defaultEngine);
      const file = join(step.temp, "wouldfail", "results.json");
      expectNotMeasured(JSON.parse(readFileSync(file, "utf8")) as ReportV1);
      expect(result.code, result.stderr).toBe(1);
      expect(step.summary()).toContain("NOT MEASURED");
      expect(step.summary()).not.toMatch(/\bPASS\b/);
    } finally {
      step.cleanup();
    }
  }, 120_000);

  it("the Stop hook blocks once, then allows and still says NOT MEASURED", async () => {
    const repo = project({ a: knowsItsLine }, { hook: { maxRounds: 3 } });
    const first = await stop(repo);
    expect(first.decision.action, first.log).toBe("block");
    const reason = stdoutJson(first).reason ?? "";
    expect(reason.split("\n")[0]).toMatch(/^## wouldfail: NOT MEASURED.* · WF-E321$/);
    expectNotMeasured(readLastReport(repo));
    const second = await stop(repo, { stopHookActive: true });
    expect(second.decision.action).toBe("allow");
    const said = stdoutJson(second).systemMessage ?? "";
    expect(said).toContain("NOT MEASURED (WF-E321)");
    expect(`${reason}\n${said}`).not.toMatch(/\bPASS\b/);
  }, 120_000);

  it("beside a fully caught file: that file misses its floor, and the verdict is a warning", async () => {
    const run = await check({ a: knowsItsLine, b: strict });
    expect(run.states.filter((s) => s.startsWith("src/a.ts"))).toEqual([NOT_LOADED, NOT_LOADED]);
    const b = run.states.filter((s) => s.startsWith("src/b.ts"));
    expect(b.length).toBeGreaterThanOrEqual(2);
    expect(b.every((s) => s.startsWith("src/b.ts: killed"))).toBe(true);
    expect(run.report.summary).toMatchObject({
      error: null,
      scoreVerdict: "pass",
      floorVerdict: "warn",
    });
    // No other finding decides it.
    expect(run.report.tamper).toEqual([]);
    expect(run.report.summary.verdict).toBe("warn");
    expect(JSON.stringify(run.report)).toContain("no mutant in this file could be measured");
  }, 120_000);
});

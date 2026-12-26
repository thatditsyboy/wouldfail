// Scope verdict wiring on real repositories: scope and generation run for real, execution is a
// fake that kills every selected mutant, and the report goes through `buildReport` and the json
// and pretty reporters. TC-SCP-042 and TC-SCP-046 (ph3 groups A to D), the Phase 1 review M5 JSON
// variants (`files`, `run.range`, `run.policySource`, `skipped`), OQ-01, OQ-02, OQ-24 and the
// WF-E318 fix line per context. Once the `run` command (3A) emits reports these become E2E.
import { afterAll, describe, expect, it } from "vitest";
import { loadGenerators, planChange } from "../../src/core/pipeline.ts";
import type { Context } from "../../src/core/types.ts";
import {
  buildReport,
  type ExecutionInput,
  type MutantOutcome,
  type ReportInput,
  renderJson,
  renderPretty,
  reportSettings,
  scopeStops,
} from "../../src/report/index.ts";
import { withoutRunInfo } from "../harness/canary-count.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { checkReport } from "../harness/report.ts";
import { type ScopeRun, scopeOf } from "../harness/scope.ts";

const repos: FixtureRepo[] = [];
function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

const ts = "export function f(a: number, b: number) {\n  return a > b ? a - b : b - a;\n}\n";
const test = 'import { f } from "../src/a";\nit("f", () => expect(f(3, 1)).toBe(2));\n';

const killed = (): MutantOutcome => ({
  status: "killed",
  statusReason: "test-failed",
  package: ".",
  tests: ["test/a.test.ts"],
  coveringTests: ["f"],
  killedBy: "test/a.test.ts > f",
  failureMessage: "expected 4 to be 2",
  durationMs: 50,
});

interface Options {
  readonly context?: Context;
  readonly mode?: "gate" | "observe";
  readonly failOn?: "fail" | "warn";
}

/** What the `run` command does with a scope analysis, minus the sandbox: stop or plan, then report. */
async function reportFor(run: ScopeRun, options: Options = {}) {
  const context = options.context ?? "cli";
  const defaults = reportSettings(run.config.values, context);
  const settings = {
    ...defaults,
    mode: options.mode ?? defaults.mode,
    failOn: options.failOn ?? defaults.failOn,
  };
  const base: ReportInput = {
    context,
    settings,
    range: run.range,
    policySource: run.config.policySource,
    concurrency: 1,
    environment: {
      node: "node 22.18.0",
      python: null,
      pythonVersion: null,
      platform: "test",
      packages: [{ root: ".", runner: "vitest", runnerVersion: "3.2.4", selection: "related" }],
    },
    scope: run.scope,
    generation: null,
    execution: null,
    tamper: [],
    errors: [],
    startedAt: "2026-12-11T10:00:00.000Z",
    timing: {
      totalMs: 1,
      phases: { scope: 1, generate: 0, sandbox: 0, baseline: 0, mutants: 0, report: 0 },
    },
  };
  if (scopeStops(run.scope)) {
    return buildReport(base);
  }
  const change = planChange(run, await loadGenerators(run));
  const execution: ExecutionInput = {
    outcomes: new Map(change.plan.dispatch.map((id) => [id, killed()])),
    canaries: { count: 2, passed: 2 },
    anomalies: 0,
    noCoveringTests: [],
  };
  return buildReport({ ...base, generation: change, execution });
}

/** The JSON document as a consumer sees it, after validation. */
function document(built: Awaited<ReturnType<typeof reportFor>>) {
  expect(checkReport(built.report)).toEqual([]);
  const json = JSON.parse(renderJson(built.report));
  expect(json.summary.exitCode).toBe(built.exitCode);
  return json;
}

describe("TC-SCP-042 source dropped by the cap never yields a pass", () => {
  const files = Object.fromEntries(
    Array.from({ length: 201 }, (_, i) => [`src/f${String(i + 1).padStart(3, "0")}.ts`, ts]),
  );
  let r: FixtureRepo;
  const shared = () => {
    r ??= repo({ base: { "README.md": "x\n" }, head: files });
    return r;
  };

  it.each(["gate", "observe"] as const)(
    "%s mode: E=3, WF-E318 repo, no mutants, cap listed",
    async (mode) => {
      const run = scopeOf(shared(), { range: "main...feature" });
      const json = document(await reportFor(run, { mode }));
      expect(json.summary).toMatchObject({ verdict: "error", exitCode: 3 });
      expect(json.summary.error).toMatchObject({
        code: "WF-E318",
        class: "repo",
        causes: ["WF-E318"],
      });
      expect(json.summary.error.message).toContain(
        "201 changed source files exceed the 200-file cap",
      );
      expect(json.skipped).toContainEqual({ path: "src/f201.ts", reason: "cap" });
      expect(json.files.map((f: { path: string }) => f.path)).toEqual(
        Object.keys(files).slice(0, 200),
      );
      expect(json.mutants).toEqual([]);
      expect(json.run.notRunReason).toBe("cannot-measure");
      const pretty = renderPretty((await reportFor(run, { mode })).report, { color: false });
      expect(pretty).toContain("src/f201.ts  excluded: cap");
      expect(pretty).not.toMatch(/\bPASS\b|✓/u);
    },
  );

  it("the fix line names no ignored flag in hook and Action context (review n1)", async () => {
    for (const context of ["hook", "action"] as const) {
      const run = scopeOf(
        shared(),
        context === "hook" ? { context } : { range: "main...feature", context },
      );
      const json = document(await reportFor(run, { context }));
      expect(json.summary.error.code, context).toBe("WF-E318");
      expect(json.summary.error.hint).not.toMatch(/--include|--|range/);
    }
  });
});

describe("TC-SCP-046 ph3 groups on real repos", () => {
  it("(A) a NUL in base source: WF-E319, the T08 error in tamper[] once, line 0, span file", async () => {
    const r = repo({
      base: { "src/a.ts": ts },
      head: { "src/a.ts": Buffer.concat([Buffer.from(ts), Buffer.from([0, 0x0a])]) },
    });
    for (const mode of ["gate", "observe"] as const) {
      const json = document(await reportFor(scopeOf(r, { range: "main...feature" }), { mode }));
      expect(json.summary).toMatchObject({ verdict: "error", exitCode: 3 });
      expect(json.summary.error).toMatchObject({ code: "WF-E319", class: "repo" });
      expect(json.skipped).toEqual([{ path: "src/a.ts", reason: "binary" }]);
      expect(json.tamper).toEqual([
        expect.objectContaining({
          rule: "T08",
          severity: "error",
          file: "src/a.ts",
          line: 0,
          span: "file",
        }),
      ]);
      expect(json.summary.tamper.errors).toBe(1);
      expect(json.mutants).toEqual([]);
      expect(json.run.notRunReason).toBe("cannot-measure");
    }
  });

  it("(A) R-WD7 d1 at report level: a move plus a 1.1 MB comment is WF-E320", async () => {
    const r = repo({
      base: { "src/a.ts": ts, "src/b.ts": ts },
      head: { "src/moved.ts": `${ts}${"// filler filler filler filler\n".repeat(36_000)}` },
      headDeletes: ["src/a.ts"],
    });
    const json = document(await reportFor(scopeOf(r, { range: "main...feature" })));
    expect(json.summary.error).toMatchObject({ code: "WF-E320", class: "repo" });
    expect(json.tamper).toEqual([
      expect.objectContaining({ file: "src/moved.ts", line: 0, span: "file" }),
    ]);
  });

  it("(B) an attribute route with a fully caught file: score pass, tamper fail, E=1 gate, E=0 observe", async () => {
    const r = repo({
      base: { "src/a.ts": ts, "test/a.test.ts": test },
      head: {
        "src/a.ts": `${ts}export const g = (x: number) => x > 0;\n`,
        ".gitattributes": "*.ts binary\n",
      },
    });
    const run = scopeOf(r, { range: "main...feature" });
    const gate = document(await reportFor(run));
    expect(gate.summary).toMatchObject({
      error: null,
      scoreVerdict: "pass",
      tamperVerdict: "fail",
      verdict: "fail",
      exitCode: 1,
    });
    expect(gate.mutants.length).toBeGreaterThan(0);
    expect(gate.tamper.filter((f: { rule: string }) => f.rule === "T08")).toHaveLength(1);
    const observe = document(await reportFor(run, { mode: "observe" }));
    expect(observe.summary).toMatchObject({ verdict: "fail", exitCode: 0 });
  });

  it("(C) a new generated file under src: warn, E=0, E=1 with --fail-on warn (TC-SCR-015 ph3)", async () => {
    const r = repo({
      base: { "src/a.ts": ts, "test/a.test.ts": test },
      head: {
        "src/gen.ts": "// @generated\nexport const g = 1;\n",
        "test/a.test.ts": `${test}it("g", () => expect(1).toBe(1));\n`,
      },
    });
    const run = scopeOf(r, { range: "main...feature" });
    const json = document(await reportFor(run));
    expect(json.summary).toMatchObject({
      scored: 0,
      tamperVerdict: "warn",
      verdict: "warn",
      exitCode: 0,
    });
    expect(json.skipped).toEqual([{ path: "src/gen.ts", reason: "generated" }]);
    expect(json.tamper).toEqual([
      expect.objectContaining({ severity: "warn", file: "src/gen.ts", line: 1, span: "line" }),
    ]);
    expect(document(await reportFor(run, { failOn: "warn" })).summary.exitCode).toBe(1);
  });

  it("(D) WF-E318 and WF-E319 in one change: causes in OQ-01 order, both visible", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 201 }, (_, i) => [`src/f${String(i + 1).padStart(3, "0")}.ts`, ts]),
    );
    const r = repo({
      base: { "src/a.ts": ts },
      head: { ...files, "src/a.ts": Buffer.concat([Buffer.from(ts), Buffer.from([0, 0x0a])]) },
    });
    const built = await reportFor(scopeOf(r, { range: "main...feature" }));
    const json = document(built);
    expect(json.summary.error).toMatchObject({ code: "WF-E319", causes: ["WF-E319", "WF-E318"] });
    expect(json.skipped).toContainEqual({ path: "src/a.ts", reason: "binary" });
    expect(
      json.skipped.filter((s: { reason: string }) => s.reason === "cap").length,
    ).toBeGreaterThan(0);
    const pretty = renderPretty(built.report, { color: false });
    expect(pretty).toContain("NOT MEASURED  WF-E319");
    expect(pretty).toContain("also WF-E318");
  });
});

describe("Phase 1 review M5: the JSON variants of the scope rows", () => {
  it("J.files, J.run.range, J.run.policySource and J.skipped match the scope analysis", async () => {
    const r = repo({
      base: { "src/a.ts": ts, "test/a.test.ts": test, "wouldfail.config.json": "{}\n" },
      head: {
        "src/a.ts": `${ts}export const h = (x: number) => x * 2;\n`,
        "dist/out.js": "x\n",
        "docs/notes.md": "# notes\n",
        "test/a.test.ts": `${test}it("h", () => expect(2).toBe(2));\n`,
      },
    });
    for (const context of ["cli", "hook", "action"] as const) {
      const run = scopeOf(r, { range: "main...feature", context });
      const json = document(await reportFor(run, { context }));
      expect(json.run.range, context).toEqual({
        input: run.range.input,
        kind: run.range.kind,
        base: run.range.base,
        head: run.range.head,
        defaultBranch: run.range.defaultBranch,
      });
      expect(json.run.context).toBe(context);
      expect(json.run.policySource).toBe(run.config.policySource);
      expect(
        json.files.map((f: { path: string; role: string; changedLines: number }) => [
          f.path,
          f.role,
          f.changedLines,
        ]),
      ).toEqual(run.scope.files.map((f) => [f.path, f.role, f.changedLines]));
      expect(json.skipped).toEqual(
        run.scope.skipped.map((s) => ({ path: s.path, reason: s.reason })),
      );
      expect(json.skipped).toContainEqual({ path: "dist/out.js", reason: "build-output" });
    }
  });

  it("TC-DET-001 in-process: the same repo gives byte-identical JSON minus timing and startedAt", async () => {
    const r = repo({
      base: { "src/a.ts": ts },
      head: { "src/a.ts": `${ts}export const k = 1 > 0;\n` },
    });
    const strip = (text: string) => {
      // PE-49: timing, run.startedAt and the canary counts are run information.
      return JSON.stringify(withoutRunInfo(JSON.parse(text)));
    };
    const one = renderJson((await reportFor(scopeOf(r, { range: "main...feature" }))).report);
    const two = renderJson((await reportFor(scopeOf(r, { range: "main...feature" }))).report);
    expect(strip(two)).toBe(strip(one));
  });
});

/**
 * R-PM4 in the shared check: an execution error the change's own runner inputs caused is class
 * `repo` with the tamper engine's `T08.unmeasurable` finding; otherwise the executor's signal
 * stands (TC-ERR-001b, N-PM-15 class by cause).
 */
import { describe, expect, it } from "vitest";
import { type CheckOptions, causesOf, decisionFor } from "../../../src/core/check.ts";
import type { ScopeAnalysis } from "../../../src/core/pipeline.ts";
import type { Verdict } from "../../../src/core/report-types.ts";
import type { ExecutionError, ExecutionSummary } from "../../../src/core/run-types.ts";
import type { RunnerInputChange, TamperResult } from "../../../src/core/types.ts";
import {
  buildReport,
  hookBlocks,
  renderAgent,
  renderMarkdown,
  renderPretty,
} from "../../../src/report/index.ts";
import { reportInput, scopeOfFiles, sourceFile } from "../../harness/report.ts";

function summary(error: ExecutionError): ExecutionSummary {
  return {
    mutants: new Map(),
    canaries: { count: 0, passed: 0 },
    baseline: { runs: 0, tests: 0, interference: [] },
    runners: [],
    testProcesses: 0,
    workers: 0,
    concurrency: 1,
    anomalies: 0,
    incomplete: false,
    error,
    warnings: [],
    noBail: false,
    timing: { seedMs: 0, baselineMs: 0, mutantsMs: 0, totalMs: 0 },
  };
}

function tamper(runnerInputs: RunnerInputChange[]): TamperResult {
  return {
    findings: [],
    verdict: "pass",
    skipped: [],
    policyFiles: [],
    runnerInputs,
    changedTests: [],
  };
}

const E304: ExecutionError = {
  code: "WF-E304",
  message: "vitest 2.1.0 is below the supported floor 3.0",
  hint: "upgrade vitest",
  errorClass: "environment",
  details: [],
  finding: null,
};

describe("causesOf (R-PM4)", () => {
  it("names the changed key and line when the change caused the error", () => {
    const out = causesOf(
      summary(E304),
      tamper([
        {
          file: "package.json",
          line: 4,
          key: "devDependencies.vitest",
          before: "^3.2.0",
          after: "2.1.0",
        },
      ]),
    );
    expect(out.causes).toHaveLength(1);
    expect(out.causes[0]?.errorClass).toBe("repo");
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]).toMatchObject({
      rule: "T08.unmeasurable",
      severity: "error",
      file: "package.json",
      line: 4,
    });
  });

  it("keeps the environment class when no runner input changed", () => {
    const out = causesOf(summary(E304), tamper([]));
    expect(out.causes[0]?.errorClass).toBe("environment");
    expect(out.causes[0]?.changedInput).toBeNull();
    expect(out.findings).toEqual([]);
  });

  it("falls back to the executor's own signal (a changed lockfile)", () => {
    const out = causesOf(
      summary({
        ...E304,
        errorClass: "repo",
        finding: {
          rule: "T08",
          subRule: "unmeasurable",
          severity: "error",
          file: "package-lock.json",
          message:
            "this change to package-lock.json leaves the test runner unusable, so the change cannot be measured",
        },
      }),
      tamper([]),
    );
    expect(out.causes[0]?.errorClass).toBe("repo");
    expect(out.causes[0]?.changedInput).toEqual({
      path: "package-lock.json",
      what: "this change to package-lock.json leaves the test runner unusable, so the change cannot be measured",
    });
  });

  it("no error, no cause", () => {
    const ok = { ...summary(E304), error: null };
    expect(causesOf(ok, tamper([]))).toEqual({ causes: [], findings: [] });
  });
});

describe("TC-MUT-053 with escalations: report ids stay contiguous (review M3)", () => {
  it("renumbers the escalations that ran after the plan's mutants and drops the rest", async () => {
    const { compactEscalations } = await import("../../../src/core/check.ts");
    const { mutantRecords, planOf } = await import("../../harness/report.ts");
    const mutants = mutantRecords([{ file: "src/a.ts" }, { file: "src/a.ts" }]);
    const reserve = mutantRecords([
      { file: "src/a.ts" },
      { file: "src/a.ts" },
      { file: "src/a.ts" },
    ]).map((m, i) => ({ ...m, id: `m${3 + i}` }));
    const plan = { ...planOf(mutants), reserve };
    const executed = (escalated: boolean) => ({
      status: "killed" as const,
      statusReason: "test-failed",
      killedBy: "t",
      failureMessage: null,
      tests: [],
      coveringTests: [],
      coveringTestsTruncated: false,
      failingTests: null,
      failingTestsComplete: null,
      durationMs: 1,
      ...(escalated ? { escalated: true } : {}),
    });
    const run = summary({ ...E304 });
    const withMutants = {
      ...run,
      error: null,
      mutants: new Map([
        ["m1", executed(false)],
        ["m2", executed(false)],
        ["m4", executed(true)],
        ["m5", executed(true)],
      ]),
    };
    const out = compactEscalations({ plan, parseErrors: [], files: [] }, withMutants);
    expect(out.change.plan.reserve?.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(out.change.plan.reserve?.map((m) => m.fingerprint)).toEqual([
      reserve[1]?.fingerprint,
      reserve[2]?.fingerprint,
    ]);
    expect([...out.summary.mutants.keys()].sort()).toEqual(["m1", "m2", "m3", "m4"]);
  });
});

describe("D2-M1 a red baseline reports its true failing-test count", () => {
  const red = (n: number): ExecutionError => ({
    code: "WF-E306",
    message: `tests fail before any mutation (${n} failing in the sandbox copy; 1 of them run the changed lines)`,
    hint: "fix the failing tests",
    errorClass: "repo",
    details: [],
    finding: null,
    failingTests: Array.from(
      { length: n },
      (_, i) => `test/t${String(i).padStart(3, "0")}.test.ts::x`,
    ),
  });

  it.each([1, 301])(
    "%i failing: failingTests (first 10) and failingTestCount in every output",
    (n) => {
      const { causes } = causesOf(summary(red(n)), tamper([]));
      expect(causes[0]?.failingTests).toHaveLength(n);
      const { report } = buildReport(
        reportInput({ scope: scopeOfFiles([sourceFile("src/a.ts")]), errors: [...causes] }),
      );
      const error = report.summary.error;
      expect(error?.failingTestCount).toBe(n);
      expect(error?.failingTests).toHaveLength(Math.min(n, 10));
      expect(error?.details[0]?.failingTestCount).toBe(n);
      const agent = renderAgent(report);
      expect(agent).toContain(`${n} tests fail on the current code`);
      expect(agent).not.toContain("0 tests fail on the current code");
      expect(agent).toContain("FAILING test/t000.test.ts::x");
      if (n > 10) {
        expect(agent).toContain(`and ${n - 10} more failing tests`);
      }
      expect(renderMarkdown(report)).toContain(`(${n} failing ${n === 1 ? "test" : "tests"})`);
      expect(renderPretty(report, { color: false })).toContain(`${n} failing`);
    },
  );
});

describe("P4-D15 decision seam", () => {
  const options = (context: "cli" | "hook", decision?: (v: Verdict) => string): CheckOptions => ({
    context,
    noBail: false,
    noStrictBaseline: false,
    keepSandbox: false,
    isolateHome: null,
    ...(decision === undefined ? {} : { decision }),
  });
  // The resolved config says blockOn fail; the policy the hook applies blocks on warn.
  const analysis = {
    config: { values: new Map([["hook.blockOn", "fail"]]) },
  } as unknown as ScopeAnalysis;

  it("prefers the decision the hook engine passes over its own config read", () => {
    const applied = (v: Verdict) => hookBlocks(v, "warn");
    const got = decisionFor(analysis, options("hook", applied)).decision;
    expect(got?.("warn")).toBe("block");
    // The fallback would read blockOn fail and allow the same verdict: the two differ.
    const fallback = decisionFor(analysis, options("hook")).decision;
    expect(fallback?.("warn")).toBe("allow");
  });

  it("outside the hook with no decision passed, the report's gate exit default applies", () => {
    expect(decisionFor(analysis, options("cli")).decision).toBeUndefined();
  });
});

// The report model, verdict part: score, floor and tamper through the report (TC-SCR-001,
// 006, 017, 018, 025, 026, 028, 030; N-PM-3; R-PM1; P4-R2; SEC-63d). Every report built here is
// validated against the committed schema and the 02 §3.1 invariants.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { MutantStatus } from "../../../src/core/mutant-types.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { type BuiltReport, buildReport, type ReportInput } from "../../../src/report/index.ts";
import {
  checkReport,
  measured,
  mutantRecords,
  outcome,
  planOf,
  reportInput,
  scopeOfFiles,
  sourceFile,
} from "../../harness/report.ts";

const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);
const built: ReportV1[] = [];
function build(input: ReportInput): BuiltReport {
  const result = buildReport(input);
  built.push(result.report);
  return result;
}
afterEach(() => {
  for (const report of built.splice(0)) {
    expect(checkReport(report)).toEqual([]);
  }
});

const many = (status: MutantStatus, n: number): MutantStatus[] => Array(n).fill(status);

describe("score and verdict through the report", () => {
  it("TC-SCR-001 killed 6, timeout 1, survived 2, uncovered 1, invalid 3", () => {
    const { report, exitCode } = build(
      measured({
        "src/a.ts": [
          ...many("killed", 6),
          "timeout",
          ...many("survived", 2),
          "uncovered",
          ...many("invalid", 3),
        ],
      }),
    );
    expect(report.summary).toMatchObject({
      score: 0.7,
      caught: 7,
      scored: 10,
      excluded: { invalid: 3, ignored: 0, equivalent: 0, notRun: 0 },
      scoreVerdict: "warn",
      verdict: "warn",
      exitCode: 0,
      error: null,
    });
    expect(exitCode).toBe(report.summary.exitCode);
  });

  it("TC-SCR-017 failOn warn makes a warn exit 1; TC-SCR-018 observe exits 0 and keeps FAIL", () => {
    const warn = measured({ "src/a.ts": [...many("killed", 7), ...many("survived", 3)] });
    expect(build(warn).exitCode).toBe(0);
    const strict = { ...warn, settings: { ...warn.settings, failOn: "warn" as const } };
    expect(build(strict).exitCode).toBe(1);
    const fail = measured({ "src/a.ts": [...many("killed", 2), ...many("survived", 8)] });
    expect(build(fail).exitCode).toBe(1);
    const observed = build({ ...fail, settings: { ...fail.settings, mode: "observe" } });
    expect(observed.report.summary.verdict).toBe("fail");
    expect(observed.exitCode).toBe(0);
  });

  it("TC-SCR-006 n = 0: nothing changed passes; all ignored/equivalent is unmeasured (PE-28); executed-but-unscored is WF-E321", () => {
    const nothing = build(measured({}));
    expect(nothing.report.summary).toMatchObject({ verdict: "pass", score: null, error: null });
    const excludedOnly = mutantRecords([
      { file: "src/a.ts", status: "ignored", reason: "guard is redundant" },
      { file: "src/a.ts", status: "equivalent", reason: "config" },
    ]);
    const excluded = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        generation: { plan: planOf(excludedOnly, []), parseErrors: [], files: [] },
        execution: {
          outcomes: new Map(),
          canaries: { count: 2, passed: 2 },
          anomalies: 0,
          noCoveringTests: [],
        },
      }),
    );
    expect(excluded.report.summary).toMatchObject({
      verdict: "unmeasured",
      score: null,
      error: null,
    });
    expect(excluded.report.summary.excluded).toMatchObject({ ignored: 1, equivalent: 1 });
    const control = measured({ "src/a.ts": ["invalid", "invalid"] });
    const outcomes = new Map(
      [...(control.execution?.outcomes.keys() ?? [])].map((id) => [
        id,
        outcome("invalid", { statusReason: "not-loaded" }),
      ]),
    );
    const err = build({
      ...control,
      execution: { ...(control.execution as NonNullable<ReportInput["execution"]>), outcomes },
    });
    expect(err.report.summary.verdict).toBe("error");
    expect(err.report.summary.error).toMatchObject({
      code: "WF-E321",
      class: "repo",
      causes: ["WF-E321"],
    });
    expect(err.exitCode).toBe(3);
  });

  it("N-PM-3 variant: an all-invalid file next to a 4/4 file gets the floor, final at least warn", () => {
    const input = measured({ "src/a.ts": many("killed", 4), "src/b.ts": many("invalid", 2) });
    const execution = input.execution as NonNullable<ReportInput["execution"]>;
    const outcomes = new Map(execution.outcomes);
    for (const m of input.generation?.plan.mutants ?? []) {
      if (m.file === "src/b.ts") {
        outcomes.set(m.id, outcome("invalid", { statusReason: "not-loaded" }));
      }
    }
    const { report } = build({ ...input, execution: { ...execution, outcomes } });
    expect(report.summary.error).toBeNull();
    expect(report.files.find((f) => f.path === "src/b.ts")).toMatchObject({
      caught: 0,
      scored: 0,
      floor: "warn",
      floorReason: "no mutant in this file could be measured",
    });
    expect(report.summary.verdict).toBe("warn");
  });

  it("TC-SCR-025 the per-file floor: 20/20 and 0/3 is a warn, and files[] says why", () => {
    const { report, exitCode } = build(
      measured({ "src/a.ts": many("killed", 20), "src/b.ts": many("survived", 3) }),
    );
    expect(report.summary).toMatchObject({
      scoreVerdict: "pass",
      floorVerdict: "warn",
      verdict: "warn",
    });
    expect(exitCode).toBe(0);
    expect(report.files.map((f) => [f.path, f.caught, f.scored, f.floor])).toEqual([
      ["src/a.ts", 20, 20, null],
      ["src/b.ts", 0, 3, "warn"],
    ]);
  });

  it("TC-SCR-026 fileFloor fail fails; off passes with no floor", () => {
    const input = measured({ "src/a.ts": many("killed", 20), "src/b.ts": many("survived", 3) });
    const at = (fileFloor: "warn" | "fail" | "off") =>
      build({
        ...input,
        settings: { ...input.settings, thresholds: { ...input.settings.thresholds, fileFloor } },
      });
    expect(at("fail")).toMatchObject({ exitCode: 1, report: { summary: { verdict: "fail" } } });
    const off = at("off");
    expect(off.report.summary.verdict).toBe("pass");
    expect(off.report.files.every((f) => f.floor === null)).toBe(true);
  });

  it("TC-SCR-030 P4-R2: a file no selected test reaches is flagged file-wide", () => {
    const { report } = build(
      measured(
        { "src/a.ts": many("killed", 4), "src/orphan.ts": ["uncovered"] },
        {},
        { noCoveringTests: ["src/orphan.ts"] },
      ),
    );
    expect(report.files.find((f) => f.path === "src/orphan.ts")).toMatchObject({
      floor: "warn",
      floorReason: "no covering tests",
    });
    expect(report.summary.verdict).toBe("warn");
  });

  it("TC-SCR-028 final = worst(score, tamper, file floor), never better than any (property)", () => {
    const fileArb = fc.array(
      fc.record({ scored: fc.integer({ min: 0, max: 6 }), caught: fc.nat() }),
      { minLength: 1, maxLength: 4 },
    );
    fc.assert(
      fc.property(
        fileArb,
        fc.array(fc.constantFrom<"error" | "warn">("error", "warn"), { maxLength: 2 }),
        fc.constantFrom<"warn" | "fail" | "off">("warn", "fail", "off"),
        (files, severities, fileFloor) => {
          const statuses: Record<string, MutantStatus[]> = {};
          files.forEach((f, i) => {
            const caught = f.scored === 0 ? 0 : f.caught % (f.scored + 1);
            statuses[`src/f${i}.ts`] = [
              ...many("killed", caught),
              ...many("survived", f.scored - caught),
            ];
          });
          const base = measured(statuses);
          const input: ReportInput = {
            ...base,
            settings: { ...base.settings, thresholds: { ...base.settings.thresholds, fileFloor } },
            tamper: severities.map((severity, i) => ({
              rule: "T01",
              severity,
              file: "test/a.test.ts",
              line: i + 1,
              baseLine: null,
              message: "m",
              evidence: "e",
              fix: "f",
            })),
          };
          const { summary } = buildReport(input).report;
          // Nothing scored on changed code ranks with a pass until something else warns (PE-28).
          const rank = { pass: 0, unmeasured: 0, warn: 1, fail: 2 } as const;
          const floors = Object.values(statuses).map((s) =>
            fileFloor !== "off" && s.length > 0 && !s.includes("killed") ? rank[fileFloor] : 0,
          );
          const tamper = severities.includes("error") ? 2 : severities.length > 0 ? 1 : 0;
          const expected = Math.max(rank[summary.scoreVerdict], tamper, ...floors);
          expect(rank[summary.verdict as "pass"]).toBe(expected);
          expect(summary.tamperVerdict).toBe(["pass", "warn", "fail"][tamper]);
        },
      ),
      { numRuns: runs(200) },
    );
  });

  it("duplicates and clamp-equivalents never count, even if an outcome is handed in for them", () => {
    const records = mutantRecords([
      { file: "src/a.ts" },
      { file: "src/a.ts", status: "equivalent", reason: "duplicate" },
      { file: "src/a.ts", status: "equivalent", reason: "pattern:clamp" },
    ]);
    const plan = planOf(records, ["m1"]);
    const { report } = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        generation: { plan, parseErrors: [], files: [] },
        execution: {
          outcomes: new Map([
            ["m1", outcome("killed")],
            ["m2", outcome("survived")],
            ["m3", outcome("survived")],
          ]),
          canaries: { count: 2, passed: 2 },
          anomalies: 0,
          noCoveringTests: [],
        },
      }),
    );
    expect(report.mutants.map((m) => [m.id, m.status, m.statusReason])).toEqual([
      ["m1", "killed", "test-failed"],
      ["m2", "equivalent", "duplicate"],
      ["m3", "equivalent", "pattern:clamp"],
    ]);
    expect(report.summary).toMatchObject({ scored: 1, caught: 1, excluded: { equivalent: 2 } });
  });

  it("a selected mutant without an outcome is not-run/aborted, and enough of them is WF-E307", () => {
    const input = measured({ "src/a.ts": many("killed", 2) });
    const execution = {
      ...(input.execution as NonNullable<ReportInput["execution"]>),
      outcomes: new Map(),
    };
    const { report } = build({ ...input, execution });
    expect(report.mutants.map((m) => m.statusReason)).toEqual(["aborted", "aborted"]);
    expect(report.run.incomplete).toBe(true);
    expect(report.summary.error?.code).toBe("WF-E307");
  });

  it("SEC-63d (TC-SCR-021, P1): timeouts over half of caught add a T-TIMEOUT warn", () => {
    const { report } = build(
      measured({ "src/a.ts": [...many("timeout", 3), ...many("killed", 2)] }),
    );
    expect(report.tamper).toEqual([
      expect.objectContaining({ rule: "T-TIMEOUT", severity: "warn", file: "" }),
    ]);
    expect(report.summary.tamperVerdict).toBe("warn");
    const half = build(
      measured({ "src/a.ts": [...many("timeout", 2), ...many("killed", 2), "survived"] }),
    );
    expect(half.report.tamper).toEqual([]);
  });
});

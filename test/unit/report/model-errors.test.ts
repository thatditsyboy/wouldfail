import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import type { ScopeFinding } from "../../../src/core/types.ts";
import { type BuiltReport, buildReport, type ReportInput } from "../../../src/report/index.ts";
import {
  checkReport,
  mutantRecords,
  planOf,
  reportInput,
  scopeOfFiles,
  sourceFile,
} from "../../harness/report.ts";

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

const t08 = (over: Partial<ScopeFinding> = {}): ScopeFinding => ({
  rule: "T08",
  severity: "error",
  file: ".gitattributes",
  path: "src/a.ts",
  line: 0,
  span: "file",
  message: "this change marks src/a.ts as binary (-diff) in .gitattributes",
  ...over,
});

describe("cannot-measure: class by cause, never a pass (TC-SCR-016, R-PM4, P2-W8)", () => {
  const stopped = (errors: ReportInput["errors"]) =>
    build(reportInput({ scope: scopeOfFiles([sourceFile("src/a.ts")]), errors }));

  it("red baseline: repo, E=3, no mutants, notRunReason cannot-measure", () => {
    const { report, exitCode } = stopped([
      { code: "WF-E306", message: "2 tests fail on unmodified code" },
    ]);
    expect(report.summary).toMatchObject({ verdict: "error", exitCode: 3 });
    expect(report.summary.error).toMatchObject({ code: "WF-E306", class: "repo" });
    expect(report.mutants).toEqual([]);
    expect(report.run.notRunReason).toBe("cannot-measure");
    expect(exitCode).toBe(3);
  });

  it("a run stopped at the baseline after generation lists no mutants (OQ-02 extended)", () => {
    const records = mutantRecords([{ file: "src/a.ts" }, { file: "src/a.ts" }]);
    const { report } = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        generation: { plan: planOf(records), parseErrors: [], files: [] },
        errors: [{ code: "WF-E314", message: "the two baseline runs disagree" }],
      }),
    );
    expect(report.mutants).toEqual([]);
    expect(report.run).toMatchObject({ notRunReason: "cannot-measure", seed: 42, candidates: 2 });
    expect(report.summary).toMatchObject({ verdict: "error", scored: 0, excluded: { notRun: 0 } });
    expect(report.summary.error?.causes).toEqual(["WF-E314"]);
  });

  it("no runner at base and head: environment; the change removed it: repo plus T08.unmeasurable", () => {
    expect(
      stopped([{ code: "WF-E303", message: "no test runner detected" }]).report.summary.error
        ?.class,
    ).toBe("environment");
    const { report } = stopped([
      {
        code: "WF-E303",
        message: "no test runner detected",
        changedInput: {
          path: "package.json",
          what: "this change to package.json removes vitest from devDependencies, so the change cannot be measured",
        },
      },
    ]);
    expect(report.summary.error?.class).toBe("repo");
    expect(report.tamper).toEqual([
      expect.objectContaining({
        rule: "T08.unmeasurable",
        severity: "error",
        file: "package.json",
        line: 0,
        span: "file",
        // The producer's whole sentence, then the code: nothing prepended (TC-SCP-048 wording).
        message:
          "this change to package.json removes vitest from devDependencies, so the change cannot be measured (WF-E303)",
      }),
    ]);
    expect(report.summary.tamperVerdict).toBe("fail");
  });

  it("WF-E322: the T08 error is in tamper[]; class internal is NOT MEASURED with exit 3", () => {
    const finding = t08({
      file: "src/a.ts",
      message: "this change makes src/a.ts impossible to analyse (parse-error)",
    });
    const repo = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        analysisFailures: [
          { path: "src/a.ts", message: "parse-error", errorClass: "repo", finding },
        ],
      }),
    );
    expect(repo.report.summary.error).toMatchObject({ code: "WF-E322", class: "repo" });
    expect(repo.report.tamper.map((f) => f.rule)).toEqual(["T08"]);
    const internal = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/b.py")]),
        analysisFailures: [
          { path: "src/b.py", message: "too-complex", errorClass: "internal", finding: null },
        ],
      }),
    );
    expect(internal.report.summary).toMatchObject({
      verdict: "error",
      exitCode: 3,
      error: { class: "internal" },
    });
  });

  it("a parse error in the generation result without analysis data is WF-E322, class repo", () => {
    const { report } = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/bad.ts")]),
        generation: {
          plan: planOf([]),
          parseErrors: [{ path: "src/bad.ts", message: "Unexpected token (2:5)" }],
          files: [{ path: "src/bad.ts", mutants: 0, uncovered: [], reason: "parse error" }],
        },
      }),
    );
    expect(report.summary.error).toMatchObject({
      code: "WF-E322",
      class: "repo",
      message: "src/bad.ts could not be analysed: parse error: Unexpected token (2:5)",
    });
    expect(report.unmutated).toEqual([{ path: "src/bad.ts", reason: "parse error" }]);
  });

  it("selected mutants with no execution and no cause are WF-E401, never a pass", () => {
    const records = mutantRecords([{ file: "src/a.ts" }]);
    const { report } = build(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        generation: { plan: planOf(records), parseErrors: [], files: [] },
      }),
    );
    expect(report.summary).toMatchObject({
      verdict: "error",
      exitCode: 4,
      error: { code: "WF-E401" },
    });
  });
});

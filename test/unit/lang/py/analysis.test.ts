import { describe, expect, it } from "vitest";
import { ERROR_CATALOGUE } from "../../../../src/core/errors.ts";
import { classifyAnalysisFailure } from "../../../../src/lang/py/analysis.ts";

describe("WF-E322: no silent analysis skips (PLAN §3.6.10 P4-W1)", () => {
  const path = "pkg/calc.py";

  it("a failure the change introduced on base source is class repo with a T08 error", () => {
    for (const head of [
      "too-complex",
      "unsupported-encoding",
      "helper-timeout",
      "helper-crash",
      "encoding",
    ] as const) {
      expect(classifyAnalysisFailure({ path, head, base: "ok", sourceAtBase: true })).toEqual({
        code: "WF-E322",
        errorClass: "repo",
        reason: head,
        finding: {
          rule: "T08",
          severity: "error",
          file: path,
          path,
          line: 0,
          span: "file",
          message: `this change makes ${path} impossible to analyse (${head})`,
        },
      });
    }
  });

  it("a new file that cannot be analysed is class repo without a T08 error", () => {
    expect(
      classifyAnalysisFailure({ path, head: "too-large", base: "absent", sourceAtBase: false }),
    ).toMatchObject({
      errorClass: "repo",
      finding: null,
    });
  });

  it("a failure the base already had is class internal, with no finding", () => {
    expect(
      classifyAnalysisFailure({
        path,
        head: "too-complex",
        base: "too-complex",
        sourceAtBase: true,
      }),
    ).toMatchObject({ errorClass: "internal", finding: null });
  });

  it("d-m2 a base that failed for another reason is class repo, not internal", () => {
    for (const [head, base] of [
      ["helper-crash", "helper-timeout"],
      ["too-complex", "too-large"],
      ["helper-output-limit", "helper-crash"],
    ] as const) {
      expect(
        classifyAnalysisFailure({ path, head, base, sourceAtBase: true }),
        `${head}/${base}`,
      ).toMatchObject({ errorClass: "repo", finding: null });
    }
    expect(
      classifyAnalysisFailure({
        path,
        head: "helper-crash",
        base: "helper-crash",
        sourceAtBase: true,
      }).errorClass,
    ).toBe("internal");
  });

  it("a genuine syntax error at head is always class repo", () => {
    expect(
      classifyAnalysisFailure({
        path,
        head: "parse-error",
        base: "parse-error",
        sourceAtBase: true,
      }),
    ).toMatchObject({ errorClass: "repo", finding: null });
    expect(
      classifyAnalysisFailure({ path, head: "parse-error", base: "ok", sourceAtBase: true }).finding
        ?.rule,
    ).toBe("T08");
  });

  it("is a catalogued exit-3 code", () => {
    expect(ERROR_CATALOGUE["WF-E322"].exitCode).toBe(3);
  });
});

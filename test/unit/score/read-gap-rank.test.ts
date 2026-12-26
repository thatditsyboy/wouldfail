// A read gap is named next to another cause, never in its place (tamper-gap merged with
// state-reset): with WF-E330 (a test left files the reset could not remove) and WF-E326 or WF-E327
// together, WF-E330 leads and the run stays repo class.
import { describe, expect, it } from "vitest";
import { orderCauses, overallClass } from "../../../src/score/causes.ts";

describe("read-gap causes rank after every other cause", () => {
  it("WF-E330 leads WF-E326 (environment) and WF-E327, and the class stays repo", () => {
    const causes = orderCauses([
      {
        code: "WF-E326",
        message: "no Python 3.10+",
        errorClass: "environment",
        changedInput: null,
      },
      {
        code: "WF-E327",
        message: "a test file does not parse",
        errorClass: "repo",
        changedInput: null,
      },
      { code: "WF-E330", message: "a test left files", errorClass: "repo", changedInput: null },
    ]);
    expect(causes.map((c) => c.code)).toEqual(["WF-E330", "WF-E326", "WF-E327"]);
    expect(overallClass(causes)).toBe("repo");
  });

  it("other causes keep their catalogue order, and gaps keep theirs", () => {
    const causes = orderCauses([
      { code: "WF-E327", message: "x", errorClass: "repo", changedInput: null },
      { code: "WF-E312", message: "x", errorClass: "repo", changedInput: null },
      { code: "WF-E306", message: "x", errorClass: "repo", changedInput: null },
      { code: "WF-E326", message: "x", errorClass: "environment", changedInput: null },
    ]);
    expect(causes.map((c) => c.code)).toEqual(["WF-E306", "WF-E312", "WF-E326", "WF-E327"]);
  });
});

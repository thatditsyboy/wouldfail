import { describe, expect, it } from "vitest";
import { decideGate, outputsOf, REPORT_PATH_OUTPUT } from "../../../src/action/gate.ts";
import { makeReport } from "../../harness/action.ts";

const gate = (over: Partial<Parameters<typeof decideGate>[0]>) =>
  decideGate({
    verdict: "pass",
    errorClass: null,
    mode: "gate",
    failOn: "fail",
    failOnError: false,
    ...over,
  }).fail;

describe("analyze gate (R2, PLAN §4.2, R-PM4)", () => {
  it("TC-ACT-012 observe never fails, whatever the verdict or error", () => {
    for (const verdict of ["pass", "warn", "fail", "error"] as const) {
      expect(
        gate({ mode: "observe", verdict, errorClass: verdict === "error" ? "repo" : null }),
      ).toBe(false);
    }
  });

  it("TC-ACT-013 / TC-ACT-014 gate fails at or above fail-on", () => {
    expect(gate({ verdict: "fail" })).toBe(true);
    expect(gate({ verdict: "warn" })).toBe(false);
    expect(gate({ verdict: "warn", failOn: "warn" })).toBe(true);
    expect(gate({ verdict: "pass", failOn: "warn" })).toBe(false);
  });

  it("N-B6-1..4-ACT / N-PM-9 a repo-caused error fails a gate regardless of fail-on-error", () => {
    expect(gate({ verdict: "error", errorClass: "repo" })).toBe(true);
    expect(gate({ verdict: "error", errorClass: "repo", failOnError: true })).toBe(true);
  });

  it("N-PM-11 / TC-ACT-015 an environment error fails only with fail-on-error", () => {
    expect(gate({ verdict: "error", errorClass: "environment" })).toBe(false);
    expect(gate({ verdict: "error", errorClass: "environment", failOnError: true })).toBe(true);
    expect(gate({ verdict: "error", errorClass: "usage" })).toBe(true);
  });

  it("P7-19 an internal error fails a gate closed whatever fail-on-error says; observe is unchanged", () => {
    expect(gate({ verdict: "error", errorClass: "internal" })).toBe(true);
    expect(gate({ verdict: "error", errorClass: "internal", failOnError: true })).toBe(true);
    expect(gate({ verdict: "error", errorClass: null })).toBe(true);
    expect(gate({ verdict: "error", errorClass: "internal", mode: "observe" })).toBe(false);
    // P2-W8: WF-E322 of class internal (the base already failed the same way) is exempt.
    expect(gate({ verdict: "error", errorClass: "internal", errorCode: "WF-E322" })).toBe(false);
    expect(
      gate({ verdict: "error", errorClass: "internal", errorCode: "WF-E322", failOnError: true }),
    ).toBe(true);
    expect(gate({ verdict: "error", errorClass: "internal", errorCode: "WF-E401" })).toBe(true);
    const reason = decideGate({
      verdict: "error",
      errorClass: "internal",
      mode: "gate",
      failOn: "fail",
      failOnError: false,
    }).reason;
    expect(reason).toContain("bug in wouldfail");
    expect(reason).toContain("issues/new");
    expect(reason).toContain("re-run the job");
    expect(reason).toContain('"mode": "observe"');
  });

  it("TC-ACT-018 outputs mirror the summary; report-path is never absolute (M-21)", () => {
    const pass = new Map(
      outputsOf(makeReport({ mutants: [{ status: "killed" }, { status: "survived" }] }), null),
    );
    expect(Object.fromEntries(pass)).toEqual({
      verdict: "pass",
      "error-class": "",
      score: "0.5",
      caught: "1",
      scored: "2",
      survived: "1",
      "tamper-errors": "0",
      "tamper-warnings": "0",
      "report-path": REPORT_PATH_OUTPUT,
    });
    const repo = new Map(
      outputsOf(makeReport({ error: { code: "WF-E314", class: "repo" } }), null),
    );
    expect(repo.get("verdict")).toBe("error");
    expect(repo.get("error-class")).toBe("repo");
    expect(repo.get("score")).toBe("");
    const env = new Map(outputsOf(null, { errorClass: "environment" }));
    expect(env.get("error-class")).toBe("environment");
    expect(env.get("report-path")).toBe("");
    expect(REPORT_PATH_OUTPUT.startsWith("/")).toBe(false);
  });
});

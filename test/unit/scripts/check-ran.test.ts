import { describe, expect, it } from "vitest";
import { ranProblems } from "../../../scripts/check-ran.mjs";

const report = (...tests: [string, string][]) =>
  JSON.stringify({
    testResults: [{ assertionResults: tests.map(([fullName, status]) => ({ fullName, status })) }],
  });

describe("check-ran: a filtered CI step proves its tests ran", () => {
  it("passes only when every wanted test passed", () => {
    const both = report(["group a", "passed"], ["group b", "passed"], ["other", "skipped"]);
    expect(ranProblems(both, 2, "group")).toEqual([]);
  });
  it.each([
    ["one is skipped", report(["group a", "passed"], ["group b", "skipped"]), "1 of 2"],
    ["both are skipped", report(["group a", "skipped"], ["group b", "skipped"]), "0 of 2"],
    ["the group was renamed", report(["renamed a", "passed"]), "0 of 0"],
    [
      "one was added",
      report(["group a", "passed"], ["group b", "passed"], ["group c", "passed"]),
      "3 of 3",
    ],
  ])("fails when %s", (_name, json, got) => {
    expect(ranProblems(json, 2, "group")).toEqual([`"group": expected 2 passed, got ${got}`]);
  });
});

// WF-E326's class (watchdog, tamper-gap review): environment only when no Python 3.10+ was found.
// The helper parses the PR's own test files, so when it crashes or times out the change may be
// the cause, and an environment-class error would not fail the Action job: class repo.
import { describe, expect, it } from "vitest";
import { tamperGapCauses } from "../../../src/core/check.ts";
import type { TamperSkippedFile } from "../../../src/core/types.ts";

const gap = (detail: string): TamperSkippedFile => ({
  path: "tests/test_a.py",
  reason: "unsupported-language",
  side: "head",
  detail,
});
const causesFor = (detail: string) =>
  tamperGapCauses({ python: [gap(detail)], head: [], base: [] }, { runnerInputs: [] }).causes;

describe("WF-E326 class", () => {
  it("no interpreter at all is environment", () => {
    const [cause] = causesFor("no Python interpreter 3.10 or newer was found");
    expect(cause).toMatchObject({ code: "WF-E326", errorClass: "environment" });
    expect(cause?.message).toContain("no Python 3.10 or newer was found");
  });

  it.each([
    "the Python helper failed: Traceback (most recent call last)",
    "the Python helper failed: timed out after 20000 ms",
  ])("a helper that ran and failed is repo: %s", (detail) => {
    const [cause] = causesFor(detail);
    expect(cause).toMatchObject({ code: "WF-E326", errorClass: "repo" });
    expect(cause?.message).toContain("the Python tamper helper failed or timed out");
  });
});

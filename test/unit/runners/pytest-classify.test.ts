/**
 * Decision table rows 10-16 for pytest, through the two functions the engine uses: the plugin's
 * result read by `parsedFromPytest`, then `classifyRun`, as `runPyAttempt` calls them (PE-59).
 */
import { describe, expect, it } from "vitest";
import { canaryPassed, classifyRun } from "../../../src/classify/status.ts";
import type { RunObservation } from "../../../src/core/run-types.ts";
import { parsedFromPytest } from "../../../src/runners/py-run.ts";
import { parsePytestResult } from "../../../src/runners/pytest.ts";

type Outcome = readonly [nodeid: string, outcome: string, message?: string];
interface Session {
  readonly status?: number | null;
  readonly signal?: string | null;
  /** The plugin's load marker, written the moment the load is proven. */
  readonly marker?: boolean;
  readonly loaded?: boolean;
  /** The exit status the plugin wrote, when it differs from the process's. */
  readonly claimed?: number;
  /** Tests that passed at baseline; the selected ones are expected in the results. */
  readonly baseline?: readonly string[];
}

/** `outcomes` null: the process left no result. */
function session(outcomes: readonly Outcome[] | null, given: Session = {}) {
  const status = given.status === undefined ? 1 : given.status;
  const result =
    outcomes === null
      ? null
      : parsePytestResult(
          Buffer.from(
            JSON.stringify({
              version: 1,
              collected: outcomes.length,
              items: outcomes.map(([id]) => id),
              outcomes: outcomes.map(([nodeid, outcome, message]) => ({
                nodeid,
                outcome,
                durationMs: 1,
                message: message ?? null,
              })),
              loaded: given.loaded ?? true,
              exitstatus: given.claimed ?? status ?? 1,
              hits: null,
            }),
          ),
        );
  const results = result === null ? null : parsedFromPytest(result, "", status);
  const observation: RunObservation = {
    status,
    signal: given.signal ?? null,
    spawnError: null,
    timedOut: false,
    resourceLimit: false,
    aborted: false,
    results,
    resultsProblem: result !== null && results === null ? "malformed" : null,
    loaded: given.marker === true || result?.loaded === true,
    durationMs: 1,
    output: "",
    contention: false,
  };
  const baselinePassed = new Set(given.baseline ?? []);
  const classified = classifyRun({
    observation,
    mode: "runner",
    baselinePassed,
    noBail: false,
    expected: baselinePassed,
  });
  return { ...classified, canary: canaryPassed(classified, observation) };
}

describe("a pytest run with failures", () => {
  it("row 10: the first failure kills, with load proof", () => {
    expect(
      session([
        ["t::a", "passed"],
        ["t::b", "failed", "boom"],
        ["t::c", "failed"],
      ]),
    ).toMatchObject({
      status: "killed",
      statusReason: "test-failed",
      killedBy: "t::b",
      failureMessage: "boom",
    });
  });
  it("row 11: a collection error is a load-error kill, also with exit 2", () => {
    for (const status of [1, 2]) {
      const run = session([["tests/test_a.py", "error", "ImportError"]], { status });
      expect(run).toMatchObject({ status: "killed", statusReason: "load-error" });
      expect(run.killedBy).toContain("tests/test_a.py");
    }
  });
  it("a setup error inside a test is a test failure", () => {
    expect(session([["t::a", "error", "fixture"]])).toMatchObject({ statusReason: "test-failed" });
  });
  it("row 13: without load proof it is invalid", () => {
    expect(session([["t::a", "failed"]], { loaded: false })).toMatchObject({
      status: "invalid",
      statusReason: "failed-without-load",
    });
  });
});

describe("a pytest process that crashed", () => {
  it("row 12: after the load (marker, no results) it is a crash kill, named", () => {
    const by = (given: Session) => session(null, { ...given, marker: true });
    expect(by({ status: null, signal: "SIGSEGV" })).toMatchObject({
      status: "killed",
      statusReason: "crash",
      killedBy: "<crash:SIGSEGV>",
    });
    expect(by({ status: 7 }).killedBy).toBe("<crash:exit 7>");
  });
  it("row 13: before the load it is invalid", () => {
    expect(session(null, { status: null, signal: "SIGKILL" })).toMatchObject({
      status: "invalid",
      statusReason: "crash-before-load",
    });
  });
  it.each([1, 2, 3, 4, 5])(
    "exit %i: a crash once a test passed, no-tests-ran when none is in the results",
    (status) => {
      const some = session([["t::a", "passed"]], { status, baseline: ["t::a", "t::b"] });
      expect(some).toMatchObject({ status: "killed", statusReason: "crash", canary: false });
      const all = session([["t::a", "passed"]], { status, baseline: ["t::a"] });
      expect(all).toMatchObject({ status: "killed", statusReason: "crash", canary: false });
      const none = session([], { status, baseline: ["t::a"] });
      expect(none).toMatchObject({
        status: "invalid",
        statusReason: "no-tests-ran",
        canary: false,
      });
    },
  );
});

describe("a pytest run that exits with 0", () => {
  it("rows 14-16: survived needs load proof and a test that ran; a non-strict xpass is a pass", () => {
    const passing: Outcome[] = [
      ["t::a", "passed"],
      ["t::b", "xpassed"],
      ["t::c", "skipped"],
    ];
    expect(session(passing, { status: 0 })).toMatchObject({ status: "survived", canary: true });
    expect(session(passing, { status: 0, loaded: false }).statusReason).toBe("not-loaded");
    expect(session([["t::a", "skipped"]], { status: 0 }).statusReason).toBe("no-tests-ran");
  });
  it("P4-W2: a test that passed at baseline and skips under the mutant means it survived", () => {
    expect(session([["t::a", "skipped"]], { status: 0, baseline: ["t::a"] }).status).toBe(
      "survived",
    );
  });
  it("PE-59: an expected test missing is inconsistent, and no canary gets through", () => {
    expect(session([["t::a", "passed"]], { status: 0, baseline: ["t::a", "t::b"] })).toMatchObject({
      status: "invalid",
      statusReason: "inconsistent",
      canary: false,
    });
  });
  it("M1: results that claim a failure, or another exit, are no evidence: neither kill nor survivor", () => {
    for (const run of [
      session([["t::a", "failed", "forged"]], { status: 0 }),
      session([["t::a", "passed"]], { status: 0, claimed: 1 }),
    ]) {
      expect(run).toMatchObject({ status: "invalid", statusReason: "no-results", canary: false });
    }
  });
});

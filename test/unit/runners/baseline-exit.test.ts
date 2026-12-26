/** The runner's exit status in the baseline: never green when it failed without a failing test. */
import { describe, expect, it } from "vitest";
import { classifyRun } from "../../../src/classify/status.ts";
import type { ParsedResults, TestOutcome } from "../../../src/core/run-types.ts";
import {
  type BaselineExit,
  judgeExits,
  PYTEST_NO_TESTS,
  runnerSaid,
} from "../../../src/runners/baseline-exit.ts";
import { parseJsResults } from "../../../src/runners/js-results.ts";

const results = (...outcomes: TestOutcome[]): ParsedResults => ({
  tests: outcomes.map((outcome, i) => ({
    id: `t::${i}`,
    file: "t",
    outcome,
    message: null,
    durationMs: 1,
  })),
  fileErrors: [],
  fileDurations: new Map(),
});
const ended = (status: number | null, ...outcomes: TestOutcome[]): BaselineExit => ({
  status,
  signal: null,
  results: results(...outcomes),
});

describe("judgeExits", () => {
  it.each([
    ["both runs end with 0", [ended(0, "passed"), ended(0, "passed")], "clean"],
    ["no related test, exit 0", [ended(0), ended(0)], "clean"],
    ["a crash before any test", [ended(1), ended(1)], "crashed"],
    ["all pass, exit 1", [ended(1, "passed"), ended(1, "passed")], "red"],
    ["only skipped tests, exit 1", [ended(1, "skipped"), ended(1, "skipped")], "red"],
    ["the first run only", [ended(1, "passed"), ended(0, "passed")], "flaky"],
    ["the second run only", [ended(0, "passed"), ended(1, "passed")], "flaky"],
    ["one run (--no-strict-baseline)", [ended(1, "passed")], "red"],
    ["failures explain the first run's exit", [ended(1, "failed"), ended(0, "passed")], "clean"],
    ["but not the second run's", [ended(1, "failed"), ended(1, "passed")], "red"],
  ] as const)("%s: %s", (_name, runs, kind) => {
    expect(judgeExits([...runs]).kind).toBe(kind);
  });

  it("obsolete snapshots alone are honest", () => {
    const run = (more: object): BaselineExit => ({
      status: 1,
      signal: null,
      results: { ...results("passed"), ...more },
    });
    expect(judgeExits([run({ obsoleteOnly: true }), run({ obsoleteOnly: true })]).kind).toBe(
      "clean",
    );
    expect(judgeExits([run({}), run({})]).kind).toBe("red");
    const both = { ...run({ obsoleteOnly: true }), unhandled: true };
    expect(judgeExits([both, both]).kind).toBe("red");
  });

  it("a run killed by a signal after its tests passed is not clean", () => {
    const killed: BaselineExit = { status: null, signal: "SIGABRT", results: results("passed") };
    expect(judgeExits([killed, killed]).kind).toBe("red");
  });

  it("pytest's 5 is honest only when no test ran", () => {
    const at = (...o: TestOutcome[]) => judgeExits([ended(5, ...o)], PYTEST_NO_TESTS).kind;
    expect([at(), at("skipped"), at("passed")]).toEqual(["clean", "clean", "red"]);
    // Another runner's 5 means nothing special.
    expect(judgeExits([ended(5)]).kind).toBe("crashed");
  });
});

describe("runnerSaid", () => {
  it("quotes the thrown error, without colours, once", () => {
    const esc = String.fromCharCode(27);
    const output = `\n RUN  v4.1.12\n${esc}[31m⎯⎯ Unhandled Rejection ⎯⎯${esc}[39m\n${esc}[31mError: socket left open${esc}[39m\n ❯ test/a.test.ts:3:9\nError: socket left open\n Tests  2 passed\n`;
    expect(runnerSaid(output)).toEqual(["Error: socket left open"]);
  });
  it("quotes jest's obsolete snapshots and pytest's exit reason", () => {
    expect(runnerSaid("PASS a\n › 1 snapshot obsolete.\nTests: 1 passed\n")).toEqual([
      "› 1 snapshot obsolete.",
    ]);
    expect(runnerSaid("1 passed\n!!!! _pytest.outcomes.Exit: licence down !!!!\n")[0]).toContain(
      "Exit: licence down",
    );
  });
  it("quotes the cause of an error too", () => {
    const output =
      "Error: [vitest-pool]: Failed to start forks worker for test files a.test.ts.\n ❯ x.js:1:2\nCaused by: Error: Failed to load url no-such-env. Does the file exist?\n ❯ y.js:3:4\n";
    expect(runnerSaid(output)).toEqual([
      "Error: [vitest-pool]: Failed to start forks worker for test files a.test.ts.",
      "Caused by: Error: Failed to load url no-such-env. Does the file exist?",
    ]);
  });
  it("falls back to the last lines, and is bounded", () => {
    expect(runnerSaid("one\ntwo\nthree\nfour\n----\n")).toEqual(["two", "three", "four"]);
    expect(runnerSaid(`Error: ${"x".repeat(5000)}`)[0]?.length).toBe(300);
    expect(runnerSaid("")).toEqual([]);
  });
});

describe("obsolete snapshots in the results and the classifier", () => {
  const file = (over: object, snapshot: object, status = "passed") =>
    Buffer.from(
      JSON.stringify({
        success: false,
        numFailedTests: 0,
        snapshot: { unchecked: 1, unmatched: 0, filesRemoved: 0, ...snapshot },
        testResults: [
          { name: "/r/t", status, assertionResults: [{ title: "a", ancestorTitles: [], status }] },
        ],
        ...over,
      }),
    );
  const only = (bytes: Buffer) => {
    const parsed = parseJsResults(bytes, ["/r"]);
    return parsed.kind === "ok" ? parsed.results.obsoleteOnly === true : parsed.kind;
  };
  it("only when nothing else can have failed the run", () => {
    expect(only(file({}, {}))).toBe(true);
    expect(only(file({}, { unchecked: 0, filesRemoved: 1 }))).toBe(true);
    // vitest fails the file as well, although its tests passed; the error is left out then.
    const failed = (message: string) =>
      file(
        {
          testResults: [
            {
              name: "/r/t",
              status: "failed",
              message,
              assertionResults: [{ title: "a", ancestorTitles: [], status: "passed" }],
            },
          ],
        },
        {},
      );
    expect(only(failed("Obsolete snapshots found when no snapshot update is expected."))).toBe(
      true,
    );
    expect(only(failed("afterAll hook failed"))).toBe(false);
    // Every other line: another cause, or no obsolete ones.
    expect(only(file({ success: true }, {}))).toBe(false);
    expect(only(file({}, { unchecked: 0 }))).toBe(false);
    expect(only(file({}, { unmatched: 1 }))).toBe(false);
    expect(only(file({ numRuntimeErrorTestSuites: 1 }, {}))).toBe(false);
    expect(only(file({ wasInterrupted: true }, {}))).toBe(false);
    expect(only(file({ numFailedTests: 1 }, {}, "failed"))).toBe(false);
    expect(only(file({ testResults: [] }, {}))).toBe(false);
  });

  const classify = (obsoleteAtBaseline: boolean, obsoleteOnly: boolean) =>
    classifyRun({
      observation: {
        status: 1,
        signal: null,
        spawnError: null,
        timedOut: false,
        resourceLimit: false,
        aborted: false,
        results: { ...results("passed"), obsoleteOnly },
        resultsProblem: null,
        loaded: true,
        durationMs: 1,
        output: "",
        contention: false,
      },
      mode: "runner",
      baselinePassed: new Set(["t::0"]),
      noBail: false,
      obsoleteAtBaseline,
    }).status;
  it("a run that fails for them alone survived, only when the baseline had them too", () => {
    expect(classify(true, true)).toBe("survived");
    expect(classify(false, true)).toBe("killed");
    expect(classify(true, false)).toBe("killed");
  });
});

import { describe, expect, it } from "vitest";
import {
  canaryPassed,
  classifyRun,
  confirmKill,
  isolationCheck,
  isRuntimeInvalid,
  needsConfirmation,
  RUNTIME_INVALID,
} from "../../../src/classify/status.ts";
import type { RunObservation, TestResult } from "../../../src/core/run-types.ts";

const t = (
  id: string,
  outcome: TestResult["outcome"],
  message: string | null = null,
): TestResult => ({
  id,
  file: id.split("::")[0] ?? id,
  outcome,
  message,
  durationMs: 1,
});

function obs(over: Partial<RunObservation> = {}): RunObservation {
  return {
    status: 0,
    signal: null,
    spawnError: null,
    timedOut: false,
    resourceLimit: false,
    aborted: false,
    results: { tests: [t("a.test.ts::x", "passed")], fileErrors: [], fileDurations: new Map() },
    resultsProblem: null,
    loaded: true,
    durationMs: 10,
    output: "",
    ...over,
  };
}

const run = (o: RunObservation, extra: { baselinePassed?: string[]; noBail?: boolean } = {}) =>
  classifyRun({
    observation: o,
    mode: "runner",
    baselinePassed: new Set(extra.baselinePassed ?? []),
    noBail: extra.noBail ?? false,
  });

describe("decision table rows 8-16 (02 §2.8, TC-CLS-008..016)", () => {
  it("row 8: aborted is not-run", () => {
    expect(run(obs({ aborted: true, timedOut: true })).status).toBe("not-run");
    expect(run(obs({ aborted: true })).statusReason).toBe("aborted");
  });

  it("row 9: timeout and resource-limit (TC-CLS-009)", () => {
    expect(run(obs({ timedOut: true }))).toMatchObject({ status: "timeout", statusReason: null });
    expect(run(obs({ resourceLimit: true }))).toMatchObject({
      status: "timeout",
      statusReason: "resource-limit",
    });
  });

  it("row 10: first failing test in runner order (TC-CLS-010)", () => {
    const o = obs({
      status: 1,
      results: {
        tests: [
          t("a.test.ts::ok", "passed"),
          t("b.test.ts::y", "failed", "boom"),
          t("a.test.ts::z", "failed"),
        ],
        fileErrors: [],
        fileDurations: new Map(),
      },
    });
    expect(run(o)).toMatchObject({
      status: "killed",
      statusReason: "test-failed",
      killedBy: "b.test.ts::y",
      failureMessage: "boom",
      failingTests: null,
    });
    expect(run(o, { noBail: true }).failingTests).toEqual(["a.test.ts::z", "b.test.ts::y"]);
  });

  it("row 11: a load error with load proof is a kill (TC-CLS-011)", () => {
    const o = obs({
      status: 1,
      results: {
        tests: [],
        fileErrors: [{ file: "a.test.ts", message: "TypeError" }],
        fileDurations: new Map(),
      },
    });
    expect(run(o)).toMatchObject({ status: "killed", statusReason: "load-error" });
    expect(run({ ...o, loaded: false })).toMatchObject({
      status: "invalid",
      statusReason: "failed-without-load",
    });
  });

  it("row 12: a crash with load proof is a kill with a crash label (TC-CLS-012)", () => {
    expect(run(obs({ status: 134, results: null }))).toMatchObject({
      status: "killed",
      statusReason: "crash",
      killedBy: "<crash:exit 134>",
    });
    expect(run(obs({ status: null, signal: "SIGKILL", results: null })).killedBy).toBe(
      "<crash:SIGKILL>",
    );
  });

  it("row 13: failures without load proof are invalid (TC-CLS-013)", () => {
    expect(run(obs({ status: 1, results: null, loaded: false })).statusReason).toBe(
      "crash-before-load",
    );
    const failed = obs({
      status: 1,
      loaded: false,
      results: { tests: [t("a::x", "failed")], fileErrors: [], fileDurations: new Map() },
    });
    expect(run(failed).statusReason).toBe("failed-without-load");
  });

  it("row 14 / 15: survival needs load proof (TC-CLS-014, TC-CLS-015)", () => {
    expect(run(obs())).toMatchObject({ status: "survived", killedBy: null });
    expect(run(obs({ loaded: false }))).toMatchObject({
      status: "invalid",
      statusReason: "not-loaded",
    });
  });

  it("row 15a: exit 0 without a results file is invalid/no-results (N-PM-2)", () => {
    for (const problem of ["missing", "malformed", "too-large"] as const) {
      expect(run(obs({ results: null, resultsProblem: problem }))).toMatchObject({
        status: "invalid",
        statusReason: "no-results",
      });
    }
  });

  it("row 16: zero tests ran", () => {
    const o = obs({
      results: { tests: [t("a::x", "skipped")], fileErrors: [], fileDurations: new Map() },
    });
    expect(run(o)).toMatchObject({ status: "invalid", statusReason: "no-tests-ran" });
  });

  it("P4-W2 / TC-CLS-022: a test that passed at baseline and skips under the mutant is a survivor", () => {
    const o = obs({
      results: { tests: [t("a::x", "skipped")], fileErrors: [], fileDurations: new Map() },
    });
    expect(run(o, { baselinePassed: ["a::x"] }).status).toBe("survived");
    const xfail = obs({
      results: { tests: [t("a::x", "xfailed")], fileErrors: [], fileDurations: new Map() },
    });
    expect(run(xfail).status).toBe("survived");
  });

  it("all tests passed but the runner exited non-zero or by signal: crash rules", () => {
    expect(run(obs({ status: 1 }))).toMatchObject({ status: "killed", statusReason: "crash" });
    expect(run(obs({ status: 1, loaded: false })).statusReason).toBe("crash-before-load");
    expect(run(obs({ status: null, signal: "SIGTERM" })).statusReason).toBe("crash");
    expect(run(obs({ status: null, signal: "SIGTERM", loaded: false })).status).toBe("invalid");
  });

  it("cmd mode: exit status only, kills labelled cmd-exit (TC-EXE-036, N-PM-35)", () => {
    const cmd = (o: RunObservation) =>
      classifyRun({ observation: o, mode: "cmd", baselinePassed: new Set(), noBail: false });
    expect(cmd(obs({ results: null }))).toMatchObject({ status: "survived" });
    expect(cmd(obs({ status: 2, results: null }))).toMatchObject({
      status: "killed",
      statusReason: "cmd-exit",
      killedBy: null,
    });
    expect(cmd(obs({ status: 2, results: null, loaded: false })).statusReason).toBe(
      "failed-without-load",
    );
    expect(
      cmd(obs({ status: null, signal: "SIGKILL", results: null, loaded: false })).statusReason,
    ).toBe("crash-before-load");
    expect(cmd(obs({ results: null, loaded: false })).statusReason).toBe("not-loaded");
    expect(cmd(obs({ results: null, loaded: null })).status).toBe("survived");
  });
});

describe("false-kill controls (M-08, N-W08-3)", () => {
  const killed = (reason: string, message: string | null = null) => ({
    status: "killed" as const,
    statusReason: reason,
    killedBy: "x",
    failureMessage: message,
    failingTests: null,
  });

  it("re-runs exactly the listed reasons and messages", () => {
    for (const reason of ["crash", "load-error"]) {
      expect(needsConfirmation(killed(reason), { startedDirty: false, output: "" })).toBe(true);
    }
    const timeout = { ...killed("x"), status: "timeout" as const, statusReason: null };
    expect(needsConfirmation(timeout, { startedDirty: false, output: "" })).toBe(true);
    expect(
      needsConfirmation(
        { ...timeout, statusReason: "resource-limit" },
        { startedDirty: false, output: "" },
      ),
    ).toBe(true);
    for (const message of [
      "EADDRINUSE :3000",
      "ECONNREFUSED",
      "ENOSPC",
      "EMFILE",
      "database is locked",
      // Python's errno texts and SQLite's table lock (QA 4a/4b, Python runners).
      "OSError: [Errno 48] Address already in use",
      "ConnectionRefusedError: [Errno 61] Connection refused",
      "OSError: [Errno 28] No space left on device",
      "OSError: [Errno 24] Too many open files",
      "sqlite3.OperationalError: database table is locked",
    ]) {
      expect(
        needsConfirmation(killed("test-failed", message), { startedDirty: false, output: "" }),
      ).toBe(true);
    }
    expect(
      needsConfirmation(killed("test-failed", "expected 1 to be 2"), {
        startedDirty: false,
        output: "",
      }),
    ).toBe(false);
    expect(needsConfirmation(killed("test-failed"), { startedDirty: true, output: "" })).toBe(true);
    // A test that prints the words on purpose gains only a re-run (P4-D10): a kill the serial
    // re-run repeats stays a kill, and one it does not repeat is a survivor, never dropped.
    const printed = killed("test-failed", "Address already in use");
    expect(needsConfirmation(printed, { startedDirty: false, output: "" })).toBe(true);
    expect(confirmKill(printed, killed("test-failed", "Address already in use"))).toBe(printed);
    expect(
      confirmKill(printed, { ...printed, status: "survived", statusReason: null }),
    ).toMatchObject({ status: "survived", statusReason: "survived-after-contention" });
    expect(
      needsConfirmation(
        { ...killed("x"), status: "survived", statusReason: null },
        { startedDirty: true, output: "" },
      ),
    ).toBe(false);
  });

  it("a re-run kill keeps the first result; a passing re-run is a survivor; nothing else counts", () => {
    const first = killed("crash");
    expect(confirmKill(first, killed("test-failed"))).toBe(first);
    expect(confirmKill(first, { ...first, status: "survived", statusReason: null })).toMatchObject({
      status: "survived",
      statusReason: "survived-after-contention",
    });
    // A re-run that proves nothing (no load proof, no results) is excluded, never a kill.
    expect(
      confirmKill(first, { ...first, status: "invalid", statusReason: "not-loaded" }),
    ).toMatchObject({ status: "invalid", statusReason: "unstable-kill" });
  });

  it("P4-D10: a suspicious kill whose serial re-run passes is survived, never dropped", () => {
    const passed = { ...killed("x"), status: "survived" as const, statusReason: null };
    for (const first of [killed("test-failed"), killed("load-error"), killed("crash")]) {
      expect(confirmKill(first, passed)).toMatchObject({
        status: "survived",
        statusReason: "survived-after-contention",
      });
    }
    // A resource cap is not a plain timeout: same rule.
    const capped = { ...killed("resource-limit"), status: "timeout" as const };
    expect(confirmKill(capped, passed).statusReason).toBe("survived-after-contention");
  });

  it("P4-D7: a plain first timeout is judged by the re-run; a pass is survived-after-timeout", () => {
    const timedOut = {
      ...killed("x"),
      status: "timeout" as const,
      statusReason: null,
      killedBy: null,
    };
    const passed = {
      ...killed("x"),
      status: "survived" as const,
      statusReason: null,
      killedBy: null,
      failingTests: ["a::x"],
    };
    expect(confirmKill(timedOut, passed)).toEqual({
      ...passed,
      statusReason: "survived-after-timeout",
    });
    // A kill or a second timeout reports what the re-run saw.
    const kill = killed("test-failed");
    expect(confirmKill(timedOut, kill)).toBe(kill);
    const again = { ...timedOut };
    expect(confirmKill(timedOut, again)).toBe(again);
    // A re-run that proves nothing says why, never survived and never a kill.
    const notLoaded = { ...passed, status: "invalid" as const, statusReason: "not-loaded" };
    expect(confirmKill(timedOut, notLoaded)).toBe(notLoaded);
  });
});

describe("canaries and isolation (R-PM1, N-PM-2)", () => {
  it("a canary passes only as survived with load proof, a passed test and parsed results", () => {
    const ok = obs();
    expect(canaryPassed(run(ok), ok)).toBe(true);
    const noResults = obs({ results: null });
    expect(canaryPassed(run(noResults), noResults)).toBe(false);
    const notLoaded = obs({ loaded: false });
    expect(canaryPassed(run(notLoaded), notLoaded)).toBe(false);
    const onlySkipped = obs({
      results: { tests: [t("a::x", "skipped")], fileErrors: [], fileDurations: new Map() },
    });
    expect(canaryPassed(run(onlySkipped, { baselinePassed: ["a::x"] }), onlySkipped)).toBe(false);
  });

  it("WF-E309 counts every runtime-invalid reason and needs >25% and at least 3", () => {
    expect([...RUNTIME_INVALID]).toEqual([
      "not-loaded",
      "failed-without-load",
      "crash-before-load",
      "unstable-kill",
      "no-tests-ran",
      "no-results",
      "inconsistent",
    ]);
    expect(isRuntimeInvalid("syntax")).toBe(false);
    const m = (status: "invalid" | "killed", statusReason: string | null) => ({
      status,
      statusReason,
    });
    const justOver = [
      m("invalid", "no-tests-ran"),
      m("invalid", "no-results"),
      m("invalid", "no-results"),
      ...Array.from({ length: 8 }, () => m("killed", "test-failed")),
    ];
    expect(isolationCheck(justOver).unproven).toBe(true);
    const justUnder = [...justOver, m("killed", null)];
    expect(isolationCheck(justUnder)).toMatchObject({
      executed: 12,
      runtimeInvalid: 3,
      unproven: false,
    });
    expect(isolationCheck([m("invalid", "not-loaded"), m("invalid", "not-loaded")]).unproven).toBe(
      false,
    );
    expect(
      isolationCheck([m("invalid", "syntax"), m("invalid", "syntax"), m("invalid", "syntax")])
        .unproven,
    ).toBe(false);
  });
});

describe("N-PM-15 results cross-check (PR-3A-7)", () => {
  const expected = (ids: string[]) => ({
    mode: "runner" as const,
    baselinePassed: new Set(ids),
    noBail: false,
    expected: new Set(ids),
  });

  it("a survivor whose results lack a baseline-passed selected test is invalid/inconsistent", () => {
    const out = classifyRun({
      observation: obs(),
      ...expected(["a.test.ts::x", "a.test.ts::y"]),
    });
    expect(out).toMatchObject({ status: "invalid", statusReason: "inconsistent" });
    expect(isRuntimeInvalid("inconsistent")).toBe(true);
  });

  it("every expected test listed (a skip of a baseline pass included) survives", () => {
    const results = {
      tests: [t("a.test.ts::x", "passed"), t("a.test.ts::y", "skipped")],
      fileErrors: [],
      fileDurations: new Map<string, number>(),
    };
    const out = classifyRun({
      observation: obs({ results }),
      ...expected(["a.test.ts::x", "a.test.ts::y"]),
    });
    expect(out.status).toBe("survived");
  });

  it("a kill is still a kill when tests are missing (bail stops the rest)", () => {
    const results = {
      tests: [t("a.test.ts::x", "failed", "boom")],
      fileErrors: [],
      fileDurations: new Map<string, number>(),
    };
    const out = classifyRun({
      observation: obs({ results, status: 1 }),
      ...expected(["a.test.ts::x", "a.test.ts::y"]),
    });
    expect(out.status).toBe("killed");
  });
});

describe("needsConfirmation with the tail's contention flag (tail-contention, N-W08-3)", () => {
  const killed = (reason: string, message: string | null = null) => ({
    status: "killed" as const,
    statusReason: reason,
    killedBy: "x",
    failureMessage: message,
    failingTests: null,
  });
  it("re-runs a plain kill when the full output held a contention marker", () => {
    const kill = killed("test-failed", "expected 1 to be 2");
    expect(needsConfirmation(kill, { startedDirty: false, output: "", contention: true })).toBe(
      true,
    );
    expect(needsConfirmation(kill, { startedDirty: false, output: "", contention: false })).toBe(
      false,
    );
    expect(needsConfirmation(kill, { startedDirty: false, output: "" })).toBe(false);
  });
});

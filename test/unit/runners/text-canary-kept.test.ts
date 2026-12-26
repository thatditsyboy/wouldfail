/**
 * WF-W220 counts only text canaries whose results are kept (watchdog on canary-w220b): a dropped
 * escalation wave's text canary must not hide the notice for a run whose kept pools had none.
 * The JS verdict (`canaryVerdict`) and the pytest one (`judgeCanariesPy`) alike.
 */
import { describe, expect, it } from "vitest";
import { judgeCanariesPy, type PyCanaryResult } from "../../../src/runners/pytest-pool.ts";
import type { CanaryResult } from "../../../src/runners/run-canaries.ts";
import type { JobStats, Run } from "../../../src/runners/run-context.ts";
import { canaryVerdict, type JobRun } from "../../../src/runners/run-mutants.ts";

const passed = (kind: "text" | "statement") =>
  ({
    kind,
    passed: true,
    classified: { status: "survived", statusReason: null },
    suspicious: false,
  }) as unknown as CanaryResult & PyCanaryResult;

function stats(): JobStats {
  return {
    canaries: { count: 0, passed: 0 },
    textCanaries: { kept: 0 },
    baselineRuns: 2,
    tests: 1,
    interference: [],
    baselineMs: 1,
    incomplete: false,
    escalationsLeft: 1,
  };
}
const run = { control: { signal: new AbortController().signal } } as unknown as Run;
const job = (s: JobStats) => ({ run, stats: s }) as unknown as JobRun;
const pools = { owedUnrun: 0 } as never;
const done = [passed("text"), passed("statement")];

describe("WF-W220 counts only text canaries whose results are kept", () => {
  it("JS: a kept job pool counts its text canary", () => {
    const s = stats();
    expect(canaryVerdict(job(s), done, 0, pools, false)).toBe(true);
    expect(s.textCanaries.kept).toBe(1);
  });

  it("JS: a dropped escalation wave (one canary never ran) counts none", () => {
    const s = stats();
    expect(canaryVerdict(job(s), done, 1, pools, true)).toBe(false);
    expect(s.textCanaries.kept).toBe(0);
  });

  it("pytest: a kept pool counts its text canary, a dropped wave none", () => {
    const kept = stats();
    expect(judgeCanariesPy(run, kept, 2, done)).toBe(true);
    expect(kept.textCanaries.kept).toBe(1);
    const dropped = stats();
    expect(judgeCanariesPy(run, dropped, 3, done, true)).toBe(false);
    expect(dropped.textCanaries.kept).toBe(0);
  });
});

import { describe, expect, it } from "vitest";
import type { MutantRecord } from "../../../src/core/mutant-types.ts";
import type { MutantExecution } from "../../../src/core/run-types.ts";
import type { PyContext } from "../../../src/runners/pytest-attempt.ts";
import { escalatePy } from "../../../src/runners/pytest-pool.ts";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { JobStats, Run } from "../../../src/runners/run-context.ts";

const record = (id: string, line: number) => ({ id, file: "pkg/a.py", line }) as MutantRecord;
const caught = { status: "killed", statusReason: "test-failed" } as MutantExecution;

function setup(left: number) {
  const aborted = new AbortController();
  aborted.abort();
  const run = {
    deadline: { signal: aborted.signal, expired: () => true },
    input: { settings: { noBail: false } },
    deps: { logger: { event: () => undefined } },
  } as unknown as Run;
  const ctx = {
    job: {
      mutants: [record("m1", 2), record("m2", 2), record("m3", 5)],
      reserve: [record("m4", 2), record("m5", 2), record("m6", 5)],
    },
  } as unknown as PyContext;
  const out = new Map<string, MutantExecution>([
    ["m1", caught],
    ["m2", { ...caught, status: "timeout" }],
    ["m3", { ...caught, status: "survived" }],
  ]);
  const stats = { escalationsLeft: left, incomplete: false } as JobStats;
  const planFor = (records: readonly MutantRecord[]): Planned[] =>
    records.map((mutant) => ({
      mutant,
      selection: { tests: ["t"], coveringTests: [] },
      timeoutMs: 5,
    }));
  return { run, ctx, out, stats, planFor };
}

describe("escalatePy (PR-3A-12, PLAN §3.6.19)", () => {
  it("picks one candidate per fully caught line and reports a deadline stop as not-run/deadline", async () => {
    const { run, ctx, out, stats, planFor } = setup(5);
    await escalatePy(run, ctx, out, stats, planFor);
    expect(out.get("m4")).toMatchObject({
      status: "not-run",
      statusReason: "deadline",
      escalated: true,
    });
    // Once per line, and never for a line with a survivor.
    expect(out.has("m5")).toBe(false);
    expect(out.has("m6")).toBe(false);
    expect(stats.escalationsLeft).toBe(4);
    // The dropped wave is recorded (P4-D15 unknowns, droppedWhy), out of time (the deadline had passed).
    expect(stats.dropped).toEqual([{ breaks: 1, lines: 1, why: "time" }]);
  });

  it("does nothing once maxMutants is used up", async () => {
    const { run, ctx, out, stats, planFor } = setup(0);
    await escalatePy(run, ctx, out, stats, planFor);
    expect(out.has("m4")).toBe(false);
    expect(stats.dropped).toBeUndefined();
  });
});

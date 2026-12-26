/**
 * PR-3A-12 at the executor (PLAN §3.6.19): when the deadline has passed before the escalations
 * of fully caught lines start, each one is still reported, as `not-run/deadline` with
 * `escalated: true`; a line with a survivor gets no escalation.
 */
import { describe, expect, it } from "vitest";
import type { MutantRecord } from "../../../src/core/mutant-types.ts";
import type { MutantExecution } from "../../../src/core/run-types.ts";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { JobStats, Run } from "../../../src/runners/run-context.ts";
import { escalate, type JobRun } from "../../../src/runners/run-mutants.ts";
import { mutantRecords } from "../../harness/report.ts";

function executed(status: MutantExecution["status"]): MutantExecution {
  return {
    status,
    statusReason: null,
    killedBy: null,
    failureMessage: null,
    tests: [],
    coveringTests: [],
    coveringTestsTruncated: false,
    failingTests: null,
    failingTestsComplete: null,
    durationMs: 1,
  };
}

describe("escalate", () => {
  it("reports escalations the deadline stopped, once per fully caught line, within the budget", async () => {
    // m1, m2 on src/a.ts lines 1-2 (both caught); m3 on src/b.ts line 1 (survived).
    const selected = mutantRecords([
      { file: "src/a.ts" },
      { file: "src/a.ts" },
      { file: "src/b.ts" },
    ]);
    const reserve: MutantRecord[] = mutantRecords([
      { file: "src/a.ts" },
      { file: "src/a.ts" },
      { file: "src/b.ts" },
    ]).map((m, i) => ({ ...m, id: `m${4 + i}` }));
    const out = new Map<string, MutantExecution>([
      ["m1", executed("killed")],
      ["m2", executed("timeout")],
      ["m3", executed("survived")],
    ]);
    const aborted = new AbortController();
    aborted.abort();
    const run = {
      deadline: { signal: aborted.signal },
      input: { settings: { noBail: false } },
    } as unknown as Run;
    const stats: JobStats = {
      canaries: { count: 0, passed: 0 },
      textCanaries: { kept: 0 },
      baselineRuns: 2,
      tests: 1,
      interference: [],
      baselineMs: 1,
      incomplete: false,
      escalationsLeft: 1,
    };
    const j = {
      run,
      job: { pkg: "", resolved: null, cmd: null, mutants: selected, reserve },
      plan: { files: new Map(), sites: new Map(), siteOf: new Map() },
      baselinePassed: new Set<string>(),
      out,
      stats,
    } as unknown as JobRun;
    const planFor = (records: readonly MutantRecord[]): Planned[] =>
      records.map((mutant) => ({
        mutant,
        selection: { tests: ["test/a.test.ts"], coveringTests: [] },
        timeoutMs: 1000,
      }));
    await escalate(j, planFor);
    // The budget allows one: line a.ts:1 comes first in priority order; b.ts:1 has a survivor.
    expect(out.get("m4")).toMatchObject({
      status: "not-run",
      statusReason: "deadline",
      escalated: true,
    });
    expect(out.has("m5")).toBe(false);
    expect(out.has("m6")).toBe(false);
    expect(stats.escalationsLeft).toBe(0);
    expect(stats.incomplete).toBe(false);
    // A wave that never started is recorded, for the WF-W210 wording.
    expect(stats.dropped).toEqual([{ breaks: 1, lines: 1, why: "time" }]);
  });
});

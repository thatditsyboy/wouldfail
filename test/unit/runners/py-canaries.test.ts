/**
 * The Python canary verdict with the deadline (review delta n1 as 84ae064 applies it to JS): a
 * canary the deadline kept from running, or whose serial 2T re-run it stopped, confirms nothing
 * and counts as never run (WF-E307); a canary that ran and failed is WF-E312, deadline or not.
 */
import { describe, expect, it } from "vitest";
import type { Classified } from "../../../src/core/run-types.ts";
import { judgeCanariesPy, type PyCanaryResult } from "../../../src/runners/pytest-pool.ts";
import { ExecutionStop, type JobStats, type Run } from "../../../src/runners/run-context.ts";

const run = (interrupted = false) => {
  const control = new AbortController();
  if (interrupted) {
    control.abort();
  }
  return { control: { signal: control.signal } } as unknown as Run;
};
const stats = () => ({ canaries: { count: 0, passed: 0 }, textCanaries: { kept: 0 } }) as JobStats;
const survived = { status: "survived", statusReason: null } as Classified;
const failed = { status: "killed", statusReason: "test-failed" } as Classified;
const ok: PyCanaryResult = {
  kind: "statement",
  passed: true,
  classified: survived,
  suspicious: false,
};
const dead: PyCanaryResult = { kind: "text", passed: false, classified: failed, suspicious: false };

function codeOf(work: () => void): string | null {
  try {
    work();
    return null;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ExecutionStop);
    return (error as ExecutionStop).failure.code;
  }
}

describe("Python canaries and the deadline (n1, P4-D8)", () => {
  it("a canary the deadline kept from running or stopped is unrun: WF-E307, not WF-E312", () => {
    const s = stats();
    expect(codeOf(() => judgeCanariesPy(run(), s, 2, [ok, null]))).toBe("WF-E307");
    // The tally still names every planned canary; only the one that ran passed.
    expect(s.canaries).toEqual({ count: 2, passed: 1 });
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 2, [null, null]))).toBe("WF-E307");
  });

  it("a canary that ran and failed is WF-E312, even when another never ran", () => {
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 2, [dead, null]))).toBe("WF-E312");
    const s = stats();
    expect(codeOf(() => judgeCanariesPy(run(), s, 2, [ok, dead]))).toBe("WF-E312");
    expect(s.canaries).toEqual({ count: 2, passed: 1 });
  });

  it("every canary ran and passed: no error; no canary at all stays WF-E312", () => {
    const s = stats();
    expect(codeOf(() => judgeCanariesPy(run(), s, 2, [ok, ok]))).toBeNull();
    expect(s.canaries).toEqual({ count: 2, passed: 2 });
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 0, []))).toBe("WF-E312");
  });

  it("an interrupt wins over both", () => {
    expect(codeOf(() => judgeCanariesPy(run(true), stats(), 2, [dead, null]))).toBe("interrupted");
  });
});

describe("P4-D18: a canary that only ran out of time is cannot-measure, never an accusation", () => {
  const timeout = { status: "timeout", statusReason: null } as Classified;
  const capped = { status: "timeout", statusReason: "output-cap" } as Classified;
  const slow: PyCanaryResult = {
    kind: "statement",
    passed: false,
    classified: timeout,
    suspicious: true,
  };
  const stopped = (work: () => void): { code: string | null; message: string; hint: string } => {
    try {
      work();
      return { code: null, message: "", hint: "" };
    } catch (error: unknown) {
      const f = (error as ExecutionStop).failure;
      return { code: f.code, message: f.message, hint: f.hint ?? "" };
    }
  };

  it("timeouts at T and 2T only: WF-E307 with the count and a time hint, class repo as WF-E307 has", () => {
    const r = stopped(() =>
      judgeCanariesPy(run(), stats(), 7, [ok, ok, slow, slow, slow, slow, slow]),
    );
    expect(r.code).toBe("WF-E307");
    expect(r.message).toContain("5 canary run(s) timed out at T and again at 2T");
    expect(r.message).toContain("2 of 7 ran and passed, none failed");
    expect(r.hint).toContain("minTimeout");
  });

  it("any real failure wins over timeouts: WF-E312", () => {
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 3, [ok, slow, dead]))).toBe("WF-E312");
  });

  it("a timeout with a reason (a resource cap) is a failure, not slowness", () => {
    const cap: PyCanaryResult = {
      kind: "text",
      passed: false,
      classified: capped,
      suspicious: false,
    };
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 2, [ok, cap]))).toBe("WF-E312");
  });

  it("a hostile test that stalls canaries gains nothing: no score, exit 3", () => {
    // Stalling every canary past 2T: the run cannot measure, so there is no verdict to win.
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 3, [slow, slow, slow]))).toBe("WF-E307");
  });

  it("an escalation wave whose canaries timed out is dropped, like one whose canaries never ran", () => {
    expect(judgeCanariesPy(run(), stats(), 2, [ok, slow], true)).toBe(false);
  });
});

describe("a dropped escalation wave's canaries (P4-D15 unknowns)", () => {
  const timeout = { status: "timeout", statusReason: null } as Classified;
  const slow: PyCanaryResult = {
    kind: "statement",
    passed: false,
    classified: timeout,
    suspicious: true,
  };
  it("a wave canary that only timed out drops the wave for 'canary' and stays out of the count", () => {
    const s = stats();
    expect(judgeCanariesPy(run(), s, 2, [ok, slow], true)).toBe(false);
    expect(s.dropWhy).toBe("canary");
    expect(s.canaries).toEqual({ count: 1, passed: 1 });
  });
  it("a wave canary that never ran drops the wave for 'time' and is not counted", () => {
    const s = stats();
    expect(judgeCanariesPy(run(), s, 2, [ok, null], true)).toBe(false);
    expect(s.dropWhy).toBe("time");
    expect(s.canaries).toEqual({ count: 1, passed: 1 });
  });
  it("a wave canary that ran and failed is still WF-E312", () => {
    expect(codeOf(() => judgeCanariesPy(run(), stats(), 2, [ok, dead], true))).toBe("WF-E312");
  });
});

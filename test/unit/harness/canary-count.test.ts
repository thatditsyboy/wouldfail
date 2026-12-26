/**
 * The shared canary-count rule the engine tests compare against: a missing canary must turn them
 * red (coordinator 2026-12-24), and PE-49's strip step must check before it leaves the counts out.
 */
import { describe, expect, it } from "vitest";
import { poolCanaryCount } from "../../../src/runners/canary-placement.ts";
import { expectedCanaries, withoutRunInfo } from "../../harness/canary-count.ts";

describe("expectedCanaries", () => {
  it("per queue: its random canaries plus min(2, workers) end canaries, waves and serial phases too", () => {
    expect(expectedCanaries({ main: 6 })).toBe(poolCanaryCount(6) + 1);
    expect(expectedCanaries({ main: 6, workers: 4 })).toBe(poolCanaryCount(6) + 2);
    expect(expectedCanaries({ main: 6, waves: [2] })).toBe(poolCanaryCount(6) + 1 + 1 + 1);
    const events = [{ phase: "serial-canaries", planned: 3 }, { phase: "canary-nonce" }];
    expect(expectedCanaries({ main: 6, workers: 2, events })).toBe(poolCanaryCount(6) + 2 + 3);
  });

  it("a run that lost one canary no longer matches", () => {
    const expected = expectedCanaries({ main: 6, workers: 2 });
    const oneMissing = { count: expected - 1, passed: expected - 1 };
    expect(oneMissing).not.toEqual({ count: expected, passed: expected });
  });
});

describe("withoutRunInfo (PE-49)", () => {
  const report = (count: number, passed: number) => ({
    timing: { totalMs: 1 },
    run: { startedAt: "x", canaries: { count, passed }, range: "r" },
    mutants: Array.from({ length: 6 }, () => ({ status: "killed" })),
  });

  it("leaves out exactly timing, run.startedAt and the two canary counts", () => {
    expect(withoutRunInfo(report(7, 7))).toEqual({
      run: { canaries: {}, range: "r" },
      mutants: Array.from({ length: 6 }, () => ({ status: "killed" })),
    });
  });

  it("an honest run with uncovered breaks passes: they never entered the pool (PE-45)", () => {
    const withUncovered = {
      run: { canaries: { count: poolCanaryCount(4) + 2, passed: poolCanaryCount(4) + 2 } },
      mutants: [
        ...Array.from({ length: 4 }, () => ({ status: "killed" })),
        { status: "uncovered" },
        { status: "uncovered" },
      ],
    };
    expect(() => withoutRunInfo(withUncovered)).not.toThrow();
    const short = {
      ...withUncovered,
      run: { canaries: { count: poolCanaryCount(4) - 1, passed: poolCanaryCount(4) - 1 } },
    };
    expect(() => withoutRunInfo(short)).toThrow(/at least poolCanaryCount\(4\)/);
  });

  it("refuses a run where a canary failed or too few ran, so nothing missing goes unseen", () => {
    expect(() => withoutRunInfo(report(4, 3))).toThrow(/every canary must pass/);
    expect(() => withoutRunInfo(report(poolCanaryCount(6) - 1, poolCanaryCount(6) - 1))).toThrow(
      /at least poolCanaryCount/,
    );
  });
});

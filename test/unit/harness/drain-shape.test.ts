import { describe, expect, it } from "vitest";
import { drainShapeProblem, type RecordedRun } from "../../harness/drain-shape.ts";

// Two workers: baseline x2, a pool of mutants (false) and pool canaries (true), then the drain
// pair together and the end canary alone. Times in seconds.
const BASELINE: RecordedRun[] = [
  [0, 1, true],
  [1, 2, true],
];
const POOL_EARLY: RecordedRun[] = [
  [3, 4, true],
  [3, 9, false],
  [4, 10, false],
  [9, 10.5, true],
];
const POOL_LATE: RecordedRun[] = [
  [3, 9, false],
  [3, 9.5, false],
  [9, 10.5, true],
  [9.5, 11, true],
];
const DRAIN: RecordedRun[] = [
  [11, 12.5, true],
  [11.05, 12.55, true],
  [13, 14.5, true],
];

describe("drain shape after the pool (P4-D17, pytest)", () => {
  it("passes with pool canaries early in the pool", () => {
    expect(drainShapeProblem([...BASELINE, ...POOL_EARLY, ...DRAIN], 5)).toBeNull();
  });

  it("passes with pool canaries after the last mutant", () => {
    expect(drainShapeProblem([...BASELINE, ...POOL_LATE, ...DRAIN], 5)).toBeNull();
  });

  it("a drain canary that starts before an earlier run ends is a failure", () => {
    const drain: RecordedRun[] = [
      [10.8, 12.5, true],
      DRAIN[1] as RecordedRun,
      DRAIN[2] as RecordedRun,
    ];
    expect(drainShapeProblem([...BASELINE, ...POOL_LATE, ...drain], 5)).toMatch(
      /before an earlier run/,
    );
  });

  it("a drain pair that does not overlap is a failure", () => {
    const drain: RecordedRun[] = [
      [11, 12.5, true],
      [12.6, 14, true],
      [14.1, 15, true],
    ];
    expect(drainShapeProblem([...BASELINE, ...POOL_LATE, ...drain], 5)).toMatch(/did not overlap/);
  });

  it("an end canary that starts before the pair ends is a failure", () => {
    const drain: RecordedRun[] = [DRAIN[0] as RecordedRun, DRAIN[1] as RecordedRun, [12, 13, true]];
    expect(drainShapeProblem([...BASELINE, ...POOL_LATE, ...drain], 5)).toMatch(/end canary/);
  });

  it("a mutant among the last three runs is a failure", () => {
    const drain: RecordedRun[] = [
      DRAIN[0] as RecordedRun,
      DRAIN[1] as RecordedRun,
      [13, 14.5, false],
    ];
    expect(drainShapeProblem([...BASELINE, ...POOL_LATE, ...drain], 5)).toMatch(/not all pristine/);
  });

  it("a missing pool canary is a failure", () => {
    const pool = POOL_LATE.slice(0, 3);
    expect(drainShapeProblem([...BASELINE, ...pool, ...DRAIN], 5)).toMatch(
      /4 canary runs recorded, the report planned 5/,
    );
  });
});

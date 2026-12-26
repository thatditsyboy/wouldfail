import { describe, expect, it } from "vitest";
import { poolCanaryCount, waveCanaryCount } from "../../../src/runners/canary-placement.ts";
import {
  eventsFromStderr,
  poolPhase,
  preQueueRuns,
  serialFresh,
} from "../../harness/canary-count.ts";

// The recorded P4-D11 honest run on one worker: one pool of 6 breaks, all of them caught (none
// invalid), and its end canary. Recorded: 15 marked runs (2 baselines, no startup run), canaries 7.
const NORMAL = [
  { event: "phase.done", phase: "canary-pool", mutants: 6, wave: false },
  { event: "phase.done", phase: "canary-end", wave: false, canaries: 1 },
];
const MAIN = 6 + poolCanaryCount(6) + 1;

describe("the pool phase of an honest run, from its events (PS-145, PS-147, PS-149)", () => {
  it("the recorded normal run: 2 runs before the pool, a pool phase of 13, 15 in all", () => {
    expect(preQueueRuns(NORMAL)).toBe(2);
    expect(poolPhase(NORMAL, false)).toEqual({ runs: MAIN, canaries: poolCanaryCount(6) + 1 });
    expect(MAIN).toBe(13);
    expect(poolPhase(NORMAL, false).canaries).toBe(7);
    expect(preQueueRuns(NORMAL) + MAIN).toBe(15);
    expect(serialFresh(NORMAL)).toBe(0);
  });

  it("the recorded red run: 18 marked runs, 3 of them from the serial phase, a pool of 13", () => {
    const red = [...NORMAL, { event: "phase.done", phase: "serial-canaries", planned: 3 }];
    expect(poolPhase(red, false)).toEqual(poolPhase(NORMAL, false));
    expect(serialFresh(red)).toBe(3);
    expect(preQueueRuns(red) + poolPhase(red, false).runs + serialFresh(red)).toBe(18);
  });

  it("a made-up run with one invalid break: it entered the pool but left no mark", () => {
    expect(poolPhase(NORMAL, false, 1)).toEqual({ runs: MAIN - 1, canaries: 7 });
  });

  it("two or more workers add one startup-measurement run each before the pool", () => {
    const two = [
      { event: "phase.done", phase: "startup-concurrent", workers: 2, startupMs: 900 },
      ...NORMAL,
    ];
    expect(preQueueRuns(two)).toBe(4);
  });

  it("keeps the main queue and an escalation wave apart", () => {
    const events = [
      ...NORMAL,
      { event: "phase.done", phase: "canary-pool", mutants: 4, wave: true },
      { event: "phase.done", phase: "canary-end", wave: true, canaries: 1 },
    ];
    expect(poolPhase(events, false).runs).toBe(MAIN);
    expect(poolPhase(events, true)).toEqual({
      runs: 4 + waveCanaryCount(4) + 1,
      canaries: waveCanaryCount(4) + 1,
    });
  });

  it("an end wave the deadline cut off adds nothing", () => {
    const cut = [
      NORMAL[0] as (typeof NORMAL)[number],
      { event: "phase.done", phase: "canary-end", wave: false, canaries: null },
    ];
    expect(poolPhase(cut, false).runs).toBe(6 + poolCanaryCount(6));
  });

  it("reads phase events from a json log and skips everything else", () => {
    const stderr = [
      "wouldfail: notice: something",
      '{"event":"phase.done","phase":"serial-canaries","planned":3}',
      '{"event":"mutant.done","id":"m1"}',
      "{not json",
    ].join("\n");
    expect(eventsFromStderr(stderr)).toEqual([
      { event: "phase.done", phase: "serial-canaries", planned: 3 },
    ]);
  });
});

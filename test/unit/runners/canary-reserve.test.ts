/**
 * Review delta n1: deadline time is held back for canaries that have not started, so a late
 * canary still runs; a mutant that would eat into that time is left `not-run/budget`. The times
 * are forecasts from measured runs when the job has them, and owed re-runs are held back too.
 */
import { describe, expect, it } from "vitest";
import { TERM_GRACE_MS } from "../../../src/exec/supervisor.ts";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { Canary } from "../../../src/runners/run-canaries.ts";
import { canaryReserve, type JobRun } from "../../../src/runners/run-mutants.ts";

function job(
  now: number,
  deadline: number,
  workers: number,
  forecast?: (p: Planned) => number,
): JobRun {
  return {
    ...(forecast === undefined ? {} : { forecast }),
    run: {
      input: { deadline },
      deps: { monotonic: () => now },
      space: { sandboxes: Array.from({ length: workers }, () => ({})) },
    },
  } as unknown as JobRun;
}

const canary = (timeoutMs: number) => ({ planned: { timeoutMs } }) as unknown as Canary;

describe("canary reserve (n1)", () => {
  it("lets a mutant start only if the remaining canaries still fit after it", () => {
    // Two canaries of 5 s on 2 workers need one wave (5 s) plus the kill grace.
    const needed = 5_000 + TERM_GRACE_MS;
    const reserve = canaryReserve(job(0, needed + 4_000, 2), [canary(5_000), canary(5_000)]);
    expect(reserve.allows(4_000)).toBe(true);
    expect(reserve.allows(4_001)).toBe(false);
  });

  it("P4-D17: holds one more wave for the pool's end canaries, which never start in the queue", () => {
    // One pool canary and two end canaries of 5 s on 2 workers: one wave for the pool canary and
    // one for the two end canaries together, which run after the queue.
    // (PE-43: the end wave is planned after the pools, so it is counted, not passed, here.)
    const one = [canary(5_000)];
    const needed = 5_000 + 5_000 + TERM_GRACE_MS;
    const reserve = canaryReserve(job(0, needed + 1_000, 2), one, 2);
    expect(reserve.allows(1_000)).toBe(true);
    expect(reserve.allows(1_001)).toBe(false);
    // The pool canary starting frees its wave; the end canaries' wave stays held.
    reserve.started();
    expect(reserve.allows(6_000)).toBe(true);
    expect(reserve.allows(6_001)).toBe(false);
  });

  it("PE-43: holds an owed partner's time until it starts, then frees it", () => {
    const partner = { timeoutMs: 4_000 } as unknown as Planned;
    // No canary left, one owed partner of 4 s on one worker: it holds 4 s plus the grace.
    const reserve = canaryReserve(job(0, 4_000 + TERM_GRACE_MS + 1_000, 1), [], 0, [partner]);
    expect(reserve.allows(1_000)).toBe(true);
    expect(reserve.allows(1_001)).toBe(false);
    reserve.partnerStarted(partner);
    expect(reserve.allows(5_000)).toBe(true);
  });

  it("frees the time once the canaries have started", () => {
    const reserve = canaryReserve(job(0, 6_000, 1), [canary(5_000)]);
    expect(reserve.allows(5_000)).toBe(false);
    reserve.started();
    expect(reserve.allows(5_000)).toBe(true);
  });

  it("counts waves when there are more canaries than workers", () => {
    const three = [canary(1_000), canary(1_000), canary(1_000)];
    const needed = 2 * 1_000 + TERM_GRACE_MS;
    expect(canaryReserve(job(0, needed + 500, 2), three).allows(500)).toBe(true);
    expect(canaryReserve(job(0, needed + 499, 2), three).allows(500)).toBe(false);
  });

  it("plans with the measured forecast, never more than T (one slow sample cannot block)", () => {
    // T is 120 s after a slow baseline sample; the measured runs take 2 s.
    const slowT = [canary(120_000), canary(120_000)];
    const deadline = 88_000;
    expect(canaryReserve(job(0, deadline, 2), slowT).allows(120_000)).toBe(false);
    const measured = canaryReserve(
      job(0, deadline, 2, () => 2_000),
      slowT,
    );
    expect(measured.cost(slowT[0]?.planned as Planned)).toBe(2_000);
    expect(measured.allows(2_000)).toBe(true);
    // A forecast above T is capped at T.
    const capped = canaryReserve(
      job(0, deadline, 2, () => 999_999),
      [canary(5_000)],
    );
    expect(capped.cost(canary(5_000).planned)).toBe(5_000);
  });

  it("holds time back for owed re-runs, also after every canary has started", () => {
    const one = canary(5_000);
    const reserve = canaryReserve(job(0, 40_000, 1), [one]);
    reserve.started();
    expect(reserve.allows(20_000)).toBe(true);
    // A suspicious canary owes an M-08 re-run (or a kill a serial confirmation): 2 x 5 s, and
    // that serial run brings canaryCount(1) = 2 fresh canaries (P4-D11) and the serial phase's
    // own end canary (P4-D14): 3 x 5 s.
    reserve.rerun(one.planned);
    const owed = 10_000 + 15_000 + TERM_GRACE_MS;
    expect(reserve.allows(40_000 - owed)).toBe(true);
    expect(reserve.allows(40_000 - owed + 1)).toBe(false);
  });
});

/**
 * P3-W1 for Python: canary positions over the dispatch order and the deadline reserve held back
 * for the canaries still to come, their re-runs and the confirmations owed.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canaryCount,
  canaryPositions,
  drainCount,
  drainPicks,
} from "../../../src/runners/canary-placement.ts";
import {
  canaryReservePy,
  finalPick,
  fittingPrefixPy,
  poolOrderPy,
  poolWantsPy,
} from "../../../src/runners/pytest-pool.ts";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { Run } from "../../../src/runners/run-context.ts";

const fresh = { random: (size: number) => randomBytes(size) } as unknown as Run;

describe("Python canary positions", () => {
  it("every position is in [0, n] and one is always in the last quarter", () => {
    for (const n of [0, 1, 3, 7, 50, 333]) {
      for (let run = 0; run < 200; run++) {
        const at = canaryPositions(fresh, n, 2 + Math.floor(n / 10));
        expect(at.every((p) => p >= 0 && p <= n)).toBe(true);
        expect(at.some((p) => p >= Math.ceil((3 * n) / 4))).toBe(true);
      }
    }
  });

  it("positions are drawn per run: the start, the middle and the very end all occur", () => {
    const n = 40;
    const seen = new Set<number>();
    for (let run = 0; run < 2000; run++) {
      for (const p of canaryPositions(fresh, n, 6)) {
        seen.add(p);
      }
    }
    expect(seen.has(0)).toBe(true);
    expect(seen.has(n)).toBe(true);
    expect(seen.size).toBeGreaterThan(n - 2);
  });
});

describe("Python canary reserve", () => {
  const at = (now: number, deadline: number, workers: number) =>
    ({
      input: { deadline },
      deps: { monotonic: () => now },
      space: { sandboxes: Array.from({ length: workers }, () => ({})) },
    }) as unknown as Run;
  const picks = (n: number, timeoutMs: number) =>
    Array.from({ length: n }, () => ({ planned: { timeoutMs } })) as never;

  it("holds back the canaries left, the drain wave and the end canary, and only what is owed", () => {
    // 4 canaries of 1 s on 2 workers: 2 s of waves, 2 s for their 4 owed partners (PE-43),
    // 1 s drain wave (P4-D17), 1 s end canary, 3 s kill grace = 9 s.
    const r = canaryReservePy(at(0, 100_000, 2), picks(4, 1000));
    expect(r.allows(91_000)).toBe(true);
    expect(r.allows(91_001)).toBe(false);
    // An owed serial run holds its 2T, and the serial phase's fresh canaries (2 for 1 run).
    r.owe({ timeoutMs: 5000 } as never);
    expect(r.allows(79_000)).toBe(true);
    expect(r.allows(79_001)).toBe(false);
    // Canaries that started leave the reserve.
    for (let i = 0; i < 4; i++) {
      r.started();
    }
    // 2 s owed partners + 1 s drain + 1 s end + 10 s owed + 2 s fresh serial canaries + 3 s
    // grace = 19 s.
    expect(r.allows(81_000)).toBe(true);
    expect(r.allows(81_001)).toBe(false);
  });

  it("plans with the measured forecast, capped at T, not with T", () => {
    const slow = canaryReservePy(at(0, 20_000, 1), picks(2, 10_000));
    // With T (10 s) two waves need 20 s + 10 s drain + 10 s end + grace: nothing may start.
    expect(slow.allows(1000)).toBe(false);
    const measured = canaryReservePy(at(0, 20_000, 1), picks(2, 10_000), () => 1000);
    // With the measured 1 s: 2 s of waves + 2 s partners + 1 s drain + 1 s end + 3 s grace = 9 s.
    expect(measured.allows(11_000)).toBe(true);
    expect(measured.allows(11_001)).toBe(false);
    expect(measured.cost({ timeoutMs: 500 } as never)).toBe(500);
  });
});

describe("Python pool order (PE-43 placement)", () => {
  const fresh = { random: (n: number) => randomBytes(n) } as unknown as Run;
  it("every mutant and canary once; one canary and its partner both in the last quarter", () => {
    for (const n of [10, 50, 120]) {
      const planned = Array.from({ length: n }, (_, i) => ({ id: i }) as unknown as Planned);
      const count = 2 + Math.floor(n / 10);
      const picks = Array.from({ length: count }, (_, i) => ({ planned: planned[i] as Planned }));
      for (let r = 0; r < 100; r++) {
        const pool = poolOrderPy(fresh, planned, picks);
        const mutants = pool.flatMap((s) => (s.kind === "mutant" ? [s.p] : []));
        expect(new Set(mutants)).toEqual(new Set(planned));
        expect(mutants).toHaveLength(n);
        expect(pool.filter((s) => s.kind === "canary")).toHaveLength(count);
        // Some canary has its partner in the last quarter with it.
        const late = Math.ceil((3 * pool.length) / 4);
        const tail = pool.slice(late);
        const pair = tail.some(
          (s) =>
            s.kind === "canary" && tail.some((t) => t.kind === "mutant" && t.p === s.c.planned),
        );
        expect(pair).toBe(true);
      }
    }
  });

  it("the end canary is one of the pool canaries; none without canaries", () => {
    expect(["a", "b"]).toContain(finalPick(fresh, ["a", "b"]));
    expect(finalPick(fresh, [])).toBeNull();
  });
});

describe("PE-43 fitting prefix", () => {
  const at = (now: number, deadline: number, workers: number) =>
    ({
      input: { deadline },
      deps: { monotonic: () => now },
      space: { sandboxes: Array.from({ length: workers }, () => ({})) },
    }) as unknown as Run;
  const planned = Array.from({ length: 10 }, () => ({ timeoutMs: 1000 }) as unknown as Planned);
  it("is the longest dispatch prefix that fits with its canaries over W and the end wave", () => {
    const cost = (p: Planned) => p.timeoutMs;
    // 2 workers, 2 canaries: n mutants need ceil((n + 2) / 2) s + 2 s end wave + 3 s grace.
    // With 12 s: ceil((n + 2) / 2) <= 7 gives n = 10 (6 s).
    expect(fittingPrefixPy(at(0, 12_000, 2), planned, cost, () => 2)).toHaveLength(10);
    // With 8 s: ceil((n + 2) / 2) <= 3 gives n = 4.
    expect(fittingPrefixPy(at(0, 8_000, 2), planned, cost, () => 2)).toHaveLength(4);
    // Nothing fits: empty, the pool is WF-E307.
    expect(fittingPrefixPy(at(0, 5_000, 2), planned, cost, () => 2)).toHaveLength(0);
  });
});

describe("P4-D17 drain canaries", () => {
  it("two distinct pool canaries with two or more workers, one with a single worker", () => {
    const r = { random: (n: number) => randomBytes(n) } as never;
    const picks = ["a", "b", "c", "d"];
    for (let i = 0; i < 50; i++) {
      const two = drainPicks(r, picks, 2);
      expect(two).toHaveLength(2);
      expect(new Set(two).size).toBe(2);
      expect(two.every((c) => picks.includes(c))).toBe(true);
    }
    expect(drainPicks(r, picks, 1)).toHaveLength(1);
    expect(drainPicks(r, ["a"], 4)).toEqual(["a"]);
    expect(drainPicks(r, [], 2)).toEqual([]);
    expect(drainCount(1)).toBe(1);
    expect(drainCount(8)).toBe(2);
  });
});

describe("PE-44 Python pool canary counts", () => {
  it("a job's pools follow max(2, min(6, k), 2 + min(10, floor(k / 10))); a wave keeps its count", () => {
    const [main, further] = poolWantsPy(false);
    for (let k = 1; k <= 130; k++) {
      const expected = Math.max(2, Math.min(6, k), 2 + Math.min(10, Math.floor(k / 10)));
      expect(main?.(k)).toBe(expected);
      expect(further?.(k)).toBe(expected);
    }
    const waves = poolWantsPy(true);
    expect(waves).toHaveLength(1);
    for (let n = 1; n <= 130; n++) {
      expect(waves[0]?.(n)).toBe(Math.max(1, canaryCount(n) - 1));
    }
  });

  it("serial phases keep canaryCount: 2 + floor(k / 10), at most 12", () => {
    expect([1, 9, 10, 31, 100, 500].map(canaryCount)).toEqual([2, 2, 3, 5, 12, 12]);
  });
});

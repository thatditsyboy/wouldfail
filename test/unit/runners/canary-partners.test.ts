/**
 * PE-43 final: the shared partner helpers in src/runners/canary-placement.ts, used by the TS/JS and
 * the Python pools alike.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assignPartners,
  canaryCount,
  drawStarted,
  partnerShortfallMessage,
  poolCanaryCount,
  shufflePool,
  waveCanaryCount,
} from "../../../src/runners/canary-placement.ts";
import type { Run } from "../../../src/runners/run-context.ts";

/** A seeded byte stream, so the statistics below cannot fail at random. */
function seeded(seed: string): Pick<Run, "random"> {
  let counter = 0;
  return {
    random: (n: number) => {
      const out = Buffer.alloc(n);
      for (let i = 0; i < n; i += 32) {
        createHash("sha256").update(`${seed}:${counter++}`).digest().copy(out, i);
      }
      return out;
    },
  };
}

describe("PE-44: pool canary counts", () => {
  it("a job's pool: max(2, min(6, k), canaryCount(k))", () => {
    const ks = [1, 2, 5, 6, 8, 10, 39, 40, 50, 120];
    expect(ks.map(poolCanaryCount)).toEqual([2, 2, 5, 6, 6, 6, 6, 6, 7, 12]);
  });

  it("serial phases and escalation waves keep their counts", () => {
    const ns = [0, 1, 2, 5, 6, 8, 9, 10, 39, 40, 50, 120, 1000];
    expect(ns.map(canaryCount)).toEqual([2, 2, 2, 2, 2, 2, 2, 3, 5, 6, 7, 12, 12]);
    expect(ns.map(waveCanaryCount)).toEqual([1, 1, 1, 1, 1, 1, 1, 2, 4, 5, 6, 11, 11]);
  });

  it("never asks a pool of k >= 2 mutants for more canaries than mutants, so partners stay distinct", () => {
    for (let k = 2; k <= 200; k++) {
      const c = poolCanaryCount(k);
      expect(c).toBeLessThanOrEqual(k);
      const partners = assignPartners(
        seeded(`d:${k}`),
        Array.from({ length: k }, (_, i) => i),
        c,
      );
      expect(new Set(partners).size).toBe(c);
    }
  });
});

describe("assignPartners", () => {
  it("draws distinct partners from the fitting part while there are enough", () => {
    const run = seeded("distinct");
    for (let trial = 0; trial < 200; trial++) {
      const partners = assignPartners(run, ["a", "b", "c", "d", "e"], 3);
      expect(partners).toHaveLength(3);
      expect(new Set(partners).size).toBe(3);
      for (const p of partners) {
        expect(["a", "b", "c", "d", "e"]).toContain(p);
      }
    }
  });

  it("shares partners when fewer mutants fit than there are canaries, down to one", () => {
    const run = seeded("shared");
    expect(new Set(assignPartners(run, ["a", "b"], 5))).toEqual(new Set(["a", "b"]));
    expect(assignPartners(run, ["only"], 4)).toEqual(["only", "only", "only", "only"]);
  });

  it("is empty when nothing fits (the pool is WF-E307) or no canary is asked for", () => {
    expect(assignPartners(seeded("none"), [], 3)).toEqual([]);
    expect(assignPartners(seeded("none"), ["a"], 0)).toEqual([]);
  });

  it("gives every fitting mutant the same chance to be a partner", () => {
    const run = seeded("fair");
    const fitting = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const counts = new Map(fitting.map((f) => [f, 0]));
    const trials = 4_000;
    for (let trial = 0; trial < trials; trial++) {
      for (const p of assignPartners(run, fitting, 2)) {
        counts.set(p, (counts.get(p) ?? 0) + 1);
      }
    }
    // Expected 2/8 of the trials each: 1000; a fixed seed, so a band of +-10% cannot flake.
    for (const [, n] of counts) {
      expect(n).toBeGreaterThan(900);
      expect(n).toBeLessThan(1100);
    }
  });
});

describe("drawStarted", () => {
  it("draws only from started mutants, uniformly, and is null when none started", () => {
    expect(drawStarted(seeded("empty"), [])).toBeNull();
    const run = seeded("started");
    const counts = new Map<string, number>();
    for (let trial = 0; trial < 3_000; trial++) {
      const p = drawStarted(run, ["x", "y", "z"]) as string;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    expect([...counts.keys()].sort()).toEqual(["x", "y", "z"]);
    for (const [, n] of counts) {
      expect(n).toBeGreaterThan(900);
      expect(n).toBeLessThan(1100);
    }
  });
});

describe("partnerShortfallMessage", () => {
  it("names how many owed mutants ran and how many never did", () => {
    expect(partnerShortfallMessage(3, 1)).toBe(
      "the budget ran out before every mutant a canary stands in for ran (2 of 3 ran, 1 never ran), so the mutant results cannot be trusted",
    );
  });
});

describe("shufflePool (PE-43 placement)", () => {
  /** A pool of n mutants (plan order 0..n-1) and canaries with the given partner indexes. */
  function pool(run: Pick<Run, "random">, n: number, partnerIdx: readonly number[]) {
    const items = Array.from({ length: n }, (_, i) => ({ id: `m${i}` }));
    const canaries = partnerIdx.map((p, i) => ({
      id: `c${i}`,
      partner: items[p] as { id: string },
    }));
    const out = shufflePool(run, items, canaries, (c) => c.partner);
    return { items, canaries, out };
  }
  const position = (out: readonly { kind: string }[], match: (s: never) => boolean) =>
    out.findIndex((s) => match(s as never));

  it("places every mutant and canary exactly once", () => {
    const { items, canaries, out } = pool(seeded("once"), 20, [1, 7, 15]);
    expect(out).toHaveLength(items.length + canaries.length);
    expect(new Set(out.map((s) => (s.kind === "item" ? s.item.id : s.canary.id))).size).toBe(23);
  });

  it.each([
    ["an early", 1],
    ["a middle", 10],
    ["a late", 18],
  ])("a canary comes before %s partner in plan order with chance 1/2", (_label, partner) => {
    const run = seeded(`order-${partner}`);
    let before = 0;
    const trials = 4_000;
    for (let t = 0; t < trials; t++) {
      // One canary, so it is also the last-quarter pair; and two more with other partners.
      const { out } = pool(run, 20, [partner, (partner + 5) % 20, (partner + 11) % 20]);
      for (const [k, p] of [partner, (partner + 5) % 20, (partner + 11) % 20].entries()) {
        const c = position(
          out,
          (s: { kind: string; canary?: { id: string } }) => s.canary?.id === `c${k}`,
        );
        const m = position(
          out,
          (s: { kind: string; item?: { id: string } }) => s.item?.id === `m${p}`,
        );
        if (c < m) {
          before++;
        }
      }
    }
    // Expected 1/2 of 3 * trials = 6000; a fixed seed, band +-3%.
    expect(before / (3 * trials)).toBeGreaterThan(0.47);
    expect(before / (3 * trials)).toBeLessThan(0.53);
  });

  it("puts one canary and its partner in the last quarter, in either order equally often", () => {
    const run = seeded("pair");
    let canaryFirst = 0;
    const trials = 4_000;
    for (let t = 0; t < trials; t++) {
      const { out } = pool(run, 20, [3]);
      const slots = out.length;
      const late = Math.ceil((3 * slots) / 4);
      const c = position(out, (s: { kind: string }) => s.kind === "canary");
      const m = position(out, (s: { kind: string; item?: { id: string } }) => s.item?.id === "m3");
      expect(c).toBeGreaterThanOrEqual(late);
      expect(m).toBeGreaterThanOrEqual(late);
      if (c < m) {
        canaryFirst++;
      }
    }
    expect(canaryFirst / trials).toBeGreaterThan(0.47);
    expect(canaryFirst / trials).toBeLessThan(0.53);
  });

  it("a pool too small for a last-quarter pair still has both orders equally likely", () => {
    const run = seeded("small");
    let canaryFirst = 0;
    const trials = 4_000;
    for (let t = 0; t < trials; t++) {
      // 1 mutant + 1 canary: 2 slots, a last quarter of 1.
      const { out } = pool(run, 1, [0]);
      if (out[0]?.kind === "canary") {
        canaryFirst++;
      }
    }
    expect(canaryFirst / trials).toBeGreaterThan(0.47);
    expect(canaryFirst / trials).toBeLessThan(0.53);
  });

  it("the plan order says nothing about the run order: mutants alike in role, alike in place", () => {
    const run = seeded("anywhere");
    const firsts = new Map<string, number>();
    for (let t = 0; t < 6_000; t++) {
      const { out } = pool(run, 6, [0, 1]);
      const first = out[0];
      const key = first?.kind === "item" ? first.item.id : "canary";
      firsts.set(key, (firsts.get(key) ?? 0) + 1);
    }
    // m2..m5 are never partners: each is as likely to run first as any other, whatever its
    // plan position. m0 and m1 are partners (one of them is held late half the time): equal too.
    const plain = ["m2", "m3", "m4", "m5"].map((id) => firsts.get(id) ?? 0);
    expect(Math.max(...plain) - Math.min(...plain)).toBeLessThan(150);
    expect(Math.abs((firsts.get("m0") ?? 0) - (firsts.get("m1") ?? 0))).toBeLessThan(150);
  });

  it.each([2, 3, 4])(
    "with %i canaries, no canary in a pool's first 3/4 has odds of at most about (1/4)^(c-1)",
    (c) => {
      const run = seeded(`front-${c}`);
      const n = 14;
      let empty = 0;
      const trials = 8_000;
      for (let t = 0; t < trials; t++) {
        const { out } = pool(
          run,
          n,
          Array.from({ length: c }, (_, k) => k),
        );
        const front = out.slice(0, Math.ceil((3 * out.length) / 4));
        if (!front.some((s) => s.kind === "canary")) {
          empty++;
        }
      }
      // The pair is held late; each other canary is uniform over all places, so it misses the
      // first three quarters with chance about 1/4.
      expect(empty / trials).toBeLessThanOrEqual((1 / 4) ** (c - 1) * 1.15);
    },
  );
});

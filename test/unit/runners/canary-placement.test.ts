/** The shared canary placement (P3-W1, P4-D11): count, positions and interleave with an end canary. */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canaryCount,
  canaryShortfallMessage,
  interleave,
} from "../../../src/runners/canary-placement.ts";
import { type Confirm, serialOrderPy } from "../../../src/runners/pytest-pool.ts";
import type { Run } from "../../../src/runners/run-context.ts";

const fresh = { random: (size: number) => randomBytes(size) } as unknown as Run;

describe("canary placement", () => {
  it("canaryCount is 2 + floor(n/10), at most 12", () => {
    expect([0, 9, 10, 55, 100, 120, 500].map(canaryCount)).toEqual([2, 2, 3, 7, 12, 12, 12]);
  });

  it("keeps every item in order, places each canary once, and puts the tail last", () => {
    const items = Array.from({ length: 30 }, (_, i) => i);
    for (let run = 0; run < 200; run++) {
      const out = interleave(fresh, items, ["a", "b", "c"], "end");
      expect(out.flatMap((s) => (s.kind === "item" ? [s.item] : []))).toEqual(items);
      expect(out.filter((s) => s.kind === "canary")).toHaveLength(4);
      expect(out.at(-1)).toEqual({ kind: "canary", canary: "end" });
    }
  });
});

describe("Python serial phase order (P4-D11)", () => {
  const confirm = (n: number): Confirm[] =>
    Array.from({ length: n }, (_, i) => ({
      p: { mutant: { id: `m${String(i).padStart(3, "0")}` } },
      first: {},
    })) as unknown as Confirm[];
  const picks = ["c1", "c2", "c3"] as never[];
  const suspicious = new Map(picks.map((c) => [c, { suspicious: true }]));

  it("no serial runs, no fresh canaries", () => {
    const { order, fresh: added } = serialOrderPy(fresh, picks, new Map(), []);
    expect(order).toEqual([]);
    expect(added).toEqual([]);
  });

  it("re-runs are mixed in, never always first, and fresh canaries follow 2 + floor(k/10)", () => {
    let rerunsFirst = 0;
    for (let run = 0; run < 300; run++) {
      const { order, fresh: added } = serialOrderPy(fresh, picks, suspicious, confirm(40));
      const k = 40 + picks.length;
      expect(added).toHaveLength(2 + Math.floor(k / 10));
      expect(order).toHaveLength(k + added.length);
      // One fresh canary in the last quarter of the serial phase.
      const late = Math.ceil((3 * k) / 4);
      let seen = 0;
      let lateFresh = false;
      for (const s of order) {
        if (s.kind === "fresh") {
          lateFresh ||= seen >= late;
        } else {
          seen++;
        }
      }
      expect(lateFresh).toBe(true);
      const firstThree = order.filter((s) => s.kind !== "fresh").slice(0, 3);
      if (firstThree.every((s) => s.kind === "rerun")) {
        rerunsFirst++;
      }
    }
    // Re-runs as a leading block would be every run; drawn positions make it rare.
    expect(rerunsFirst).toBeLessThan(30);
  });
});

describe("canaryShortfallMessage", () => {
  it("says how many ran and passed, that none failed, and how many never ran", () => {
    expect(canaryShortfallMessage(3, 2)).toBe(
      "the budget ran out before every canary ran (3 of 5 ran and passed, none failed, 2 never ran), so the mutant results cannot be trusted",
    );
  });
});

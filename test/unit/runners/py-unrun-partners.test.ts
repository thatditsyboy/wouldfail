/**
 * PE-43 for Python: when a partner a pool canary stands in for never ran, the run stops with
 * WF-E307, and the pool's canaries are counted first, as the JS flow counts them. Before this, the
 * report said 0 canaries though every one had run and passed (TC-EXE-058 under load, trial12d).
 */
import { describe, expect, it } from "vitest";
import { stopForUnrunPartners } from "../../../src/runners/pytest-pool.ts";
import type { JobStats } from "../../../src/runners/run-context.ts";

const stats = () => ({ canaries: { count: 0, passed: 0 } }) as unknown as JobStats;
const pick = (planned: string) => ({ planned }) as never;
const passed = { passed: true } as never;

describe("a Python pool whose canary partner never ran", () => {
  it("stops with WF-E307 and still counts the canaries that were planned and passed", () => {
    const s = stats();
    const picks = [pick("m1"), pick("m2"), pick("m2"), pick("m3"), pick("m4"), pick("m5")];
    expect(() =>
      stopForUnrunPartners(s, picks, [passed, passed, passed, passed, passed, passed], 1),
    ).toThrow(expect.objectContaining({ failure: expect.objectContaining({ code: "WF-E307" }) }));
    expect(s.canaries).toEqual({ count: 6, passed: 6 });
  });

  it("counts a planned canary that did not run as planned but not passed", () => {
    const s = stats();
    expect(() => stopForUnrunPartners(s, [pick("m1"), pick("m2")], [passed], 1)).toThrow();
    expect(s.canaries).toEqual({ count: 2, passed: 1 });
  });
});

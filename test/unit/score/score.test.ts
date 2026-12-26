// SCR: score formula, display, thresholds, score and tamper verdicts, the per-file floor
// (06a TC-SCR-001..010, 013, 025, 027; FR-40..44; PLAN §3.6.3 as amended by R-PM1 and P4-R2).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { MutantStatus } from "../../../src/core/mutant-types.ts";
import {
  caughtOf,
  displayPercent,
  EMPTY_TALLY,
  fileFloor,
  floorReason,
  formatScore,
  scoredOf,
  scoreOf,
  scoreVerdict,
  type Tally,
  tally,
  tamperVerdict,
  worst,
} from "../../../src/score/score.ts";

const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);
const DEFAULTS = { warnBelow: 0.8, failBelow: 0.6, minMutants: 5 };
const of = (caught: number, scored: number): Tally => ({
  ...EMPTY_TALLY,
  killed: caught,
  survived: scored - caught,
});

/**
 * Independent oracle for FR-42 with thresholds as integer percents: exact integer arithmetic,
 * no floating point at all.
 */
function oracle(
  caught: number,
  scored: number,
  th: { warn: number; fail: number; min: number },
): "pass" | "warn" | "fail" {
  if (scored === 0) {
    return "pass";
  }
  if (scored < th.min) {
    return caught < scored ? "warn" : "pass";
  }
  if (100 * caught < th.fail * scored) {
    return "fail";
  }
  return 100 * caught < th.warn * scored ? "warn" : "pass";
}

describe("score formula", () => {
  it("TC-SCR-001 killed 6, timeout 1, survived 2, uncovered 1, invalid 3", () => {
    const t = tally([
      ...Array<MutantStatus>(6).fill("killed"),
      "timeout",
      "survived",
      "survived",
      "uncovered",
      "invalid",
      "invalid",
      "invalid",
    ]);
    expect(caughtOf(t)).toBe(7);
    expect(scoredOf(t)).toBe(10);
    expect(scoreOf(t)).toBe(0.7);
    expect(t.invalid).toBe(3);
  });

  it("TC-SCR-002 excluded statuses never change the score (property)", () => {
    const scoredArb = fc.array(
      fc.constantFrom<MutantStatus>("killed", "timeout", "survived", "uncovered"),
    );
    const excludedArb = fc.array(
      fc.constantFrom<MutantStatus>("invalid", "ignored", "equivalent", "not-run"),
    );
    fc.assert(
      fc.property(scoredArb, excludedArb, (scored, excluded) => {
        const base = tally(scored);
        const mixed = tally([...excluded, ...scored]);
        expect(scoreOf(mixed)).toBe(scoreOf(base));
        expect(scoreVerdict(mixed, DEFAULTS)).toBe(scoreVerdict(base, DEFAULTS));
      }),
      { numRuns: runs(300) },
    );
  });

  it("TC-SCR-022 (P1) serialises as the IEEE-754 double of caught/scored", () => {
    expect(JSON.stringify(scoreOf(of(7, 10)))).toBe("0.7");
    expect(JSON.stringify(scoreOf(of(1, 3)))).toBe("0.3333333333333333");
    expect(scoreOf(EMPTY_TALLY)).toBeNull();
  });
});

describe("display", () => {
  it("TC-SCR-003 199/250 shows 79% and is a warn at warnBelow 80", () => {
    expect(formatScore(199, 250)).toBe("199/250 (79%)");
    expect(scoreVerdict(of(199, 250), DEFAULTS)).toBe("warn");
  });

  it("TC-SCR-004 never rounds up (property and fixed points)", () => {
    expect([displayPercent(2, 3), displayPercent(1, 3), displayPercent(999, 1000)]).toEqual([
      66, 33, 99,
    ]);
    expect(displayPercent(1, 1)).toBe(100);
    expect(formatScore(0, 0)).toBe("n/a");
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), fc.nat(), (scored, c) => {
        const caught = c % (scored + 1);
        const shown = displayPercent(caught, scored);
        expect(shown).toBeLessThanOrEqual((100 * caught) / scored);
        expect(shown * scored).toBeLessThanOrEqual(100 * caught);
        expect((shown + 1) * scored).toBeGreaterThan(100 * caught);
      }),
      { numRuns: runs(500) },
    );
  });
});

describe("score verdict (FR-42)", () => {
  it("TC-SCR-005 exact boundaries: 4/5 at warnBelow 80 passes; 0.7999 warns", () => {
    expect(scoreVerdict(of(4, 5), DEFAULTS)).toBe("pass");
    expect(scoreVerdict(of(7999, 10_000), DEFAULTS)).toBe("warn");
  });

  it("TC-SCR-006 n = 0 is a pass at score level (the error case is decided with the causes)", () => {
    expect(scoreVerdict(EMPTY_TALLY, DEFAULTS)).toBe("pass");
    expect(scoreVerdict({ ...EMPTY_TALLY, ignored: 3, equivalent: 2 }, DEFAULTS)).toBe("pass");
    expect(scoreOf({ ...EMPTY_TALLY, ignored: 3 })).toBeNull();
  });

  it("TC-SCR-007 n < minMutants: 3 scored with 1 survivor warns; 3/3 passes; 4 scored with 0 caught warns", () => {
    expect(scoreVerdict(of(2, 3), DEFAULTS)).toBe("warn");
    expect(scoreVerdict(of(3, 3), DEFAULTS)).toBe("pass");
    expect(scoreVerdict(of(0, 4), DEFAULTS)).toBe("warn");
    expect(scoreVerdict({ ...EMPTY_TALLY, killed: 2, uncovered: 1 }, DEFAULTS)).toBe("warn");
  });

  it("TC-SCR-008 6/10 is warn, TC-SCR-009 5/10 is fail", () => {
    expect(scoreVerdict(of(6, 10), DEFAULTS)).toBe("warn");
    expect(scoreVerdict(of(5, 10), DEFAULTS)).toBe("fail");
  });

  it("TC-SCR-011 (P1) minMutants 0: one survivor fails", () => {
    expect(scoreVerdict(of(0, 1), { ...DEFAULTS, minMutants: 0 })).toBe("fail");
  });

  it("TC-SCR-010 oracle sweep: scored 0..40 x caught 0..scored x 3 threshold sets", () => {
    const sets = [
      { warn: 80, fail: 60, min: 5 },
      { warn: 90, fail: 50, min: 1 },
      { warn: 57, fail: 57, min: 0 },
    ];
    for (const th of sets) {
      const fractions = { warnBelow: th.warn / 100, failBelow: th.fail / 100, minMutants: th.min };
      for (let scored = 0; scored <= 40; scored++) {
        for (let caught = 0; caught <= scored; caught++) {
          expect(scoreVerdict(of(caught, scored), fractions), `${caught}/${scored}`).toBe(
            oracle(caught, scored, th),
          );
        }
      }
    }
  });

  it("TC-SCR-010 property: exact fraction comparison for any integer-percent thresholds", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.nat(),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 20 }),
        (scored, c, a, b, min) => {
          const caught = scored === 0 ? 0 : c % (scored + 1);
          const th = { warn: Math.max(a, b), fail: Math.min(a, b), min };
          const fractions = { warnBelow: th.warn / 100, failBelow: th.fail / 100, minMutants: min };
          expect(scoreVerdict(of(caught, scored), fractions)).toBe(oracle(caught, scored, th));
        },
      ),
      { numRuns: runs(1000) },
    );
  });
});

describe("tamper verdict (FR-43) and worst", () => {
  it("TC-SCR-013 any error fails; else any warn warns; else pass", () => {
    expect(tamperVerdict([])).toBe("pass");
    expect(tamperVerdict(["warn"])).toBe("warn");
    expect(tamperVerdict(["warn", "error", "warn"])).toBe("fail");
    expect(worst()).toBe("pass");
    expect(worst("pass", "warn")).toBe("warn");
    expect(worst("fail", "warn", "pass")).toBe("fail");
  });
});

describe("per-file floor (PLAN §3.6.3, R-PM1, P4-R2)", () => {
  const measure = (t: Tally, executed = scoredOf(t), noCoveringTests = false) => ({
    tally: t,
    executed,
    noCoveringTests,
  });

  it("TC-SCR-025 0/3 caught fires the floor; 20/20 does not", () => {
    expect(fileFloor(measure(of(0, 3)), "warn")).toEqual({ floor: "warn", reason: "0/3 caught" });
    expect(fileFloor(measure(of(20, 20)), "warn")).toEqual({ floor: null, reason: null });
  });

  it("TC-SCR-026 fileFloor values: fail, off, warn", () => {
    expect(fileFloor(measure(of(0, 3)), "fail").floor).toBe("fail");
    expect(fileFloor(measure(of(0, 3)), "off")).toEqual({ floor: null, reason: null });
    expect(fileFloor(measure(of(0, 3)), "warn").floor).toBe("warn");
  });

  it("TC-SCR-027 what counts", () => {
    // only uncovered mutants: no test at all (B9, P4-R2)
    expect(floorReason(measure({ ...EMPTY_TALLY, uncovered: 3 }, 0))).toBe("no covering tests");
    // 0 scored, nothing executed (all equivalent or ignored): no floor
    expect(floorReason(measure({ ...EMPTY_TALLY, equivalent: 2, ignored: 1 }, 0))).toBeNull();
    // executed mutants, none scored (all runtime-invalid or not-run): R-PM1
    expect(floorReason(measure({ ...EMPTY_TALLY, invalid: 2, notRun: 1 }, 2))).toBe(
      "no mutant in this file could be measured",
    );
    // 1/4: the score thresholds handle it
    expect(floorReason(measure(of(1, 4)))).toBeNull();
  });

  it("TC-SCR-030 a file no selected test reaches is flagged file-wide, even with no mutant", () => {
    expect(floorReason(measure(EMPTY_TALLY, 0, true))).toBe("no covering tests");
    expect(floorReason(measure({ ...EMPTY_TALLY, uncovered: 1 }, 0, true))).toBe(
      "no covering tests",
    );
    // a caught mutant proves a test reaches the file, whatever the selection said
    expect(floorReason(measure(of(1, 2), 2, true))).toBeNull();
  });
});

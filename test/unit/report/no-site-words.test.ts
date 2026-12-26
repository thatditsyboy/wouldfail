/**
 * A Python wave dropped for want of a canary site (coordinator ruling, option 2): its breaks are
 * unknowns, never "not run in time". The counted-as-missed line and the WF-E307 counts name the
 * real cause, alone and next to budget cuts or runs without a usable result.
 */
import { describe, expect, it } from "vitest";
import { NO_CANARY_SITE } from "../../../src/core/mutant-types.ts";
import type { ReportV1, Verdict } from "../../../src/core/report-types.ts";
import { buildReport } from "../../../src/report/index.ts";
import type { MutantOutcome } from "../../../src/report/input.ts";
import { countedAsMissed, noResultCounts, whyCounted } from "../../../src/report/views.ts";
import { measured, outcome } from "../../harness/report.ts";

const RESULT = {
  killed: () => outcome("killed"),
  survived: () => outcome("survived"),
  noSite: () => outcome("not-run", { statusReason: NO_CANARY_SITE, durationMs: 0 }),
  late: () => outcome("not-run", { statusReason: "budget", durationMs: 0 }),
  empty: () => outcome("invalid", { statusReason: "no-results" }),
} satisfies Record<string, () => MutantOutcome>;
type Kind = keyof typeof RESULT;

function built(kinds: Partial<Record<Kind, number>>) {
  const list = (Object.entries(kinds) as [Kind, number][]).flatMap(([k, n]) =>
    Array.from({ length: n }, () => k),
  );
  const base = measured({ "src/a.ts": list.map(() => "killed" as const) });
  const { generation, execution } = base;
  if (generation === null || execution === null) {
    throw new Error("measured() has both");
  }
  const outcomes = new Map(
    generation.plan.mutants.map((m, i) => [m.id, RESULT[list[i] ?? "killed"]()]),
  );
  return buildReport({
    ...base,
    decision: (v: Verdict) => (v === "fail" ? "fail" : "ok"),
    execution: { ...execution, outcomes },
  });
}
const report = (kinds: Partial<Record<Kind, number>>): ReportV1 => built(kinds).report;
const w210 = (kinds: Partial<Record<Kind, number>>) => {
  const found = built(kinds).advisories.find((a) => a.code === "WF-W210");
  expect(found).toBeDefined();
  return found as NonNullable<typeof found>;
};
const LIMIT =
  "wouldfail could not place a check break on these lines; this is a limit of wouldfail, not of your tests, and a larger budget does not help";

const NOT_RUN_NO_SITE = "not run because no line in the extra round could take a check break";

describe("breaks dropped for want of a canary site get their own words", () => {
  it("alone: counted as missed with the real cause, never as not run in time", () => {
    // 20/20 caught; 10 dropped: 20/30 is a warn either way, so they count as missed.
    const r = report({ killed: 20, noSite: 10 });
    expect(r.summary.error).toBeNull();
    const line = countedAsMissed(r);
    expect(line).toBe(`10 of them gave no result and count as missed (10 ${NOT_RUN_NO_SITE}).`);
    expect(line).not.toContain("in time");
    const one = r.mutants.find((m) => m.statusReason?.endsWith(NO_CANARY_SITE));
    expect(one).toBeDefined();
    expect(whyCounted(one as NonNullable<typeof one>)).toBe(NOT_RUN_NO_SITE);
  });

  it("mixed with budget cuts: each cause has its own count", () => {
    const r = report({ killed: 20, noSite: 5, late: 5 });
    expect(countedAsMissed(r)).toBe(
      `10 of them gave no result and count as missed (5 not run in time, 5 ${NOT_RUN_NO_SITE}).`,
    );
  });

  it("mixed with runs without a usable result: each cause has its own count", () => {
    const r = report({ killed: 20, noSite: 5, empty: 3 });
    expect(countedAsMissed(r)).toBe(
      `8 of them gave no result and count as missed (5 ${NOT_RUN_NO_SITE}, 3 ended without a usable result).`,
    );
  });

  it("a WF-E307: the counts name every cause", () => {
    // 16/24 measured; the 11 unknowns decide FAIL against WARN.
    const r = report({ killed: 16, survived: 8, noSite: 6, late: 3, empty: 2 });
    expect(r.summary.error?.code).toBe("WF-E307");
    expect(noResultCounts(r)).toBe(
      ` (3 not run in time, 6 ${NOT_RUN_NO_SITE}, 2 ended without a usable result)`,
    );
  });

  it("a WF-E307 from dropped breaks alone blames no budget", () => {
    const r = report({ killed: 16, survived: 8, noSite: 11 });
    expect(r.summary.error?.code).toBe("WF-E307");
    expect(r.summary.error?.message).toContain(
      "because no line in the extra round could take a check break",
    );
    expect(r.summary.error?.hint ?? "").not.toContain("budget");
    expect(noResultCounts(r)).toBe(` (11 ${NOT_RUN_NO_SITE})`);
  });

  it("the notice says it is a limit of wouldfail, and gives no budget hint when that is the only cause", () => {
    const alone = w210({ killed: 20, noSite: 10 });
    expect(alone.message).toContain(LIMIT);
    expect(alone.hint).not.toContain("budget");
  });

  it("mixed with budget cuts: the notice keeps the limit sentence and the budget hint for the rest", () => {
    const mixed = w210({ killed: 20, noSite: 5, late: 5 });
    expect(mixed.message).toContain(LIMIT);
    expect(mixed.hint).toContain("raise `budget`");
  });

  it("without dropped breaks the notice is as before", () => {
    const late = w210({ killed: 20, late: 10 });
    expect(late.message).not.toContain("limit of wouldfail");
    expect(late.hint).toContain("raise `budget`");
  });
});

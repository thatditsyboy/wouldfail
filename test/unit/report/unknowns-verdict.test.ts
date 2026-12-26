/**
 * PE-62: when the unknown mutants change no decision but would change the verdict, the report
 * shows the worse one. PASS and WARN both exit 0 at `failOn: fail`, so without this rule a run
 * that is WARN with its unknowns counted as missed read PASS. The unknowns are counted in the
 * mutants themselves, so score, file floor, tamper verdict and every output agree.
 */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { annotationsFor } from "../../../src/action/annotations.ts";
import { invariantProblem } from "../../../src/action/artifact.ts";
import {
  COUNTED_AS_MISSED,
  isCountedAsMissed,
  UNCONFIRMED_KILL,
} from "../../../src/core/mutant-types.ts";
import type { Verdict } from "../../../src/core/report-types.ts";
import { detailLines } from "../../../src/hook/outcome.ts";
import {
  buildReport,
  hookBlocks,
  renderAgent,
  renderMarkdown,
  renderPretty,
} from "../../../src/report/index.ts";
import type { MutantOutcome, ReportInput } from "../../../src/report/input.ts";
import { checkReport, measured, outcome } from "../../harness/report.ts";

const KINDS = {
  killed: () => outcome("killed"),
  survived: () => outcome("survived"),
  budget: () => outcome("not-run", { statusReason: "budget", durationMs: 0 }),
  unconfirmed: () => outcome("not-run", { statusReason: UNCONFIRMED_KILL }),
  inconsistent: () => outcome("invalid", { statusReason: "inconsistent" }),
  "no-results": () => outcome("invalid", { statusReason: "no-results" }),
  "unstable-kill": () => outcome("invalid", { statusReason: "unstable-kill" }),
} satisfies Record<string, () => MutantOutcome>;
type Kind = keyof typeof KINDS;
const isKnown = (k: Kind) => k === "killed" || k === "survived";
const times = (count: number, k: Kind): Kind[] => Array.from({ length: count }, () => k);

type Files = Readonly<Record<string, readonly Kind[]>>;
interface Options {
  readonly failOn?: "fail" | "warn";
  readonly blockOn?: "fail" | "warn";
  readonly thresholds?: Partial<ReportInput["settings"]["thresholds"]>;
}

function build(files: Files, { failOn = "fail", blockOn, thresholds }: Options = {}) {
  const base = measured(
    Object.fromEntries(Object.entries(files).map(([f, l]) => [f, l.map(() => "killed" as const)])),
  );
  const kinds = Object.values(files).flat();
  const outcomes = new Map(
    (base.generation?.plan.mutants ?? []).map((m, i) => [m.id, KINDS[kinds[i] ?? "killed"]()]),
  );
  const input: ReportInput = {
    ...base,
    settings: {
      ...base.settings,
      mode: "gate",
      failOn,
      thresholds: { ...base.settings.thresholds, ...thresholds },
    },
    ...(blockOn === undefined ? {} : { decision: (v: Verdict) => hookBlocks(v, blockOn) }),
    execution: { ...(base.execution as NonNullable<ReportInput["execution"]>), outcomes },
  };
  const built = buildReport(input);
  // The schema, and the checks the report and badge jobs make before they show a report.
  expect(checkReport(built.report)).toEqual([]);
  expect(invariantProblem(built.report)).toBeNull();
  return { report: built.report, s: built.report.summary, notices: built.advisories };
}

const missed = (files: Files): Files =>
  Object.fromEntries(
    Object.entries(files).map(([f, l]) => [f, l.map((k): Kind => (isKnown(k) ? k : "survived"))]),
  );

describe("PE-62: decisions agree and verdicts differ", () => {
  it("1 caught and 2 runs without all their tests: WARN 1 of 3, never PASS 1 of 1", () => {
    const { s, report, notices } = build({
      "pkg/cap.py": ["killed", ...times(2, "inconsistent")],
    });
    expect(s).toMatchObject({ verdict: "warn", caught: 1, scored: 3, exitCode: 0, error: null });
    expect(s.score).toBeCloseTo(1 / 3);
    expect(report.files[0]).toMatchObject({ caught: 1, scored: 3 });
    expect(notices.map((n) => n.code)).toEqual(["WF-W210"]);
    expect(notices[0]?.message).toContain("2 mutant(s) counted as missed");
    expect(notices[0]?.message).toContain("2 inconsistent");
  });

  it("24 caught and 12 that the budget stopped: WARN 24 of 36, the notice names the 12", () => {
    const { s, notices } = build({ "src/a.ts": [...times(24, "killed"), ...times(12, "budget")] });
    expect(s).toMatchObject({ verdict: "warn", caught: 24, scored: 36, exitCode: 0, error: null });
    expect(notices.map((n) => n.code)).toEqual(["WF-W210"]);
    expect(notices[0]?.message).toContain("12 mutant(s) counted as missed");
    expect(notices[0]?.message).toContain("did not run");
  });

  it("the hook at blockOn fail lets the stop through, and shows the worse result", () => {
    const { s } = build(
      { "src/a.ts": [...times(24, "killed"), ...times(12, "budget")] },
      { blockOn: "fail" },
    );
    expect(s).toMatchObject({ verdict: "warn", caught: 24, scored: 36, error: null });
  });
});

describe("PE-62: the other two rows stay as they were", () => {
  it("decisions differ: WF-E307, no score", () => {
    const files: Files = { "src/a.ts": [...times(24, "killed"), ...times(12, "budget")] };
    const { s } = build(files, { failOn: "warn" });
    expect(s).toMatchObject({ verdict: "error", score: null, exitCode: 3 });
    expect(s.error?.code).toBe("WF-E307");
  });
  it("decision and verdict agree: the measured result and the notice", () => {
    const { s, notices } = build({
      "src/a.ts": [...times(27, "killed"), ...times(3, "inconsistent")],
    });
    expect(s).toMatchObject({ verdict: "pass", caught: 27, scored: 27 });
    expect(notices.map((n) => n.code)).toEqual(["WF-W210"]);
  });
});

describe("PE-62: over any mix of unknowns", () => {
  const RANK: Record<string, number> = { pass: 0, unmeasured: 0, warn: 1, fail: 2, error: 3 };
  const kind = fc.constantFrom(...(Object.keys(KINDS) as Kind[]));
  const files = fc
    .tuple(
      fc.array(kind, { minLength: 1, maxLength: 24 }),
      fc.array(kind, { minLength: 0, maxLength: 8 }),
    )
    .map(
      ([a, b]): Files => (b.length === 0 ? { "src/a.ts": a } : { "src/a.ts": a, "pkg/b.py": b }),
    );

  it.each(["fail", "warn"] as const)(
    "the reported verdict is never better than with every unknown missed, failOn %s",
    (failOn) => {
      fc.assert(
        fc.property(files, (f) => {
          const reported = build(f, { failOn }).s;
          const worst = build(missed(f), { failOn }).s;
          expect(RANK[reported.verdict]).toBeGreaterThanOrEqual(RANK[worst.verdict] as number);
          expect(reported.exitCode).toBeGreaterThanOrEqual(worst.exitCode);
          if (reported.error === null) {
            expect(reported.verdict).toBe(worst.verdict);
          }
        }),
        { numRuns: 400 },
      );
    },
  );

  // About one in five unknown: where PASS and WARN lie on either side of the threshold.
  const mostlyCaught = fc
    .array(fc.oneof({ weight: 4, arbitrary: fc.constant<Kind>("killed") }, kind), {
      minLength: 5,
      maxLength: 30,
    })
    .map((l): Files => ({ "src/a.ts": l.slice(4), "pkg/b.py": l.slice(0, 4) }));
  it("once they are counted, score, floor, tamper and files are those of the worst case", () => {
    let seen = 0;
    fc.assert(
      fc.property(mostlyCaught, (f) => {
        const { report } = build(f);
        if (report.mutants.some(isCountedAsMissed)) {
          seen += 1;
          const worst = build(missed(f)).report;
          expect(report.summary).toEqual(worst.summary);
          expect(report.files).toEqual(worst.files);
          expect(report.tamper).toEqual(worst.tamper);
        }
      }),
      { numRuns: 400 },
    );
    expect(seen).toBeGreaterThan(20);
  });
});

describe("PE-62: no output says the tests passed for a break without a result", () => {
  const { report } = build({
    "src/a.ts": [...times(24, "killed"), ...times(1, "survived"), ...times(11, "budget")],
    "src/b.ts": [...times(8, "killed"), ...times(1, "inconsistent")],
  });
  const sentence =
    "12 of them gave no result and count as missed (11 not run in time, 1 ended without all its tests).";
  it("the list carries the reason, and only the real survivor has none", () => {
    const survived = report.mutants.filter((m) => m.status === "survived");
    expect(survived).toHaveLength(13);
    expect(survived.filter((m) => m.statusReason === "counted-as-missed: budget")).toHaveLength(11);
    expect(survived.filter((m) => m.statusReason === null)).toHaveLength(1);
  });
  it("text, comment and agent say it once with the counts, and label each break", () => {
    const pretty = renderPretty(report, { color: false });
    const comment = renderMarkdown(report, {});
    const agent = renderAgent(report);
    // The comment also holds the agent message, folded.
    for (const [text, count] of [
      [pretty, 1],
      [comment, 2],
      [agent, 1],
    ] as const) {
      expect(text.split(sentence).length - 1).toBe(count);
    }
    expect(agent).toContain("32 caught, 1 survived, 12 without a result, 0 on lines no test runs");
    expect(comment).toContain("(1 survived, 12 without a result, 0 on lines no test runs)");
    expect(comment.match(/no test noticed/g)).toHaveLength(1);
    expect(pretty).toContain("survived 1, 12 without a result");
    expect(pretty).toContain("every test still passed (1)");
    expect(pretty).toContain("No result, counted as missed (12)");
    expect(comment.match(/^\| survived \|/gm)).toHaveLength(1);
    expect(comment).toContain("| no result |");
    expect(agent.match(/^SURVIVED /gm)).toHaveLength(1);
    expect(agent).toMatch(/^NO RESULT .* counted as missed: not run in time/m);
  });
  it("with no real survivor the comment offers no stub", () => {
    const { report: only } = build({
      "src/a.ts": [...times(24, "killed"), ...times(12, "budget")],
    });
    expect(renderMarkdown(only, {})).not.toContain("test stub");
  });
  it("annotations too", () => {
    const lines = new Map(report.files.map((f) => [f.path, [1, 2, 3, 4, 5]]));
    const notes = annotationsFor(report, lines).filter((a) => a.title.includes("no result"));
    expect(notes.length).toBeGreaterThan(0);
    expect(notes[0]?.message).toContain("no result, counted as missed");
  });
});

describe("PE-64: who else reads a survived break", () => {
  it("the reason prefix is public: fixed, in the schema and in the docs", () => {
    expect(COUNTED_AS_MISSED).toBe("counted-as-missed: ");
    for (const file of ["schema/report.v1.json", "docs/reading-the-report.md"]) {
      expect(readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8")).toContain(
        COUNTED_AS_MISSED,
      );
    }
  });

  it("the error rules see the real results: 6 of 10 not run stays WF-E307", () => {
    const { s, report } = build({
      "src/a.ts": [...times(4, "killed"), ...times(6, "budget")],
    });
    expect(s.error?.code).toBe("WF-E307");
    expect(s.error?.message).toContain("6 of 10 selected mutants did not run");
    expect(report.mutants.filter((m) => m.status === "not-run")).toHaveLength(6);
  });

  it("WF-E309 and WF-E321 too, with every break as it ended", () => {
    const many = build({ "src/a.ts": [...times(6, "killed"), ...times(4, "inconsistent")] });
    expect(many.s.error?.causes).toContain("WF-E309");
    expect(many.report.mutants.filter((m) => m.status === "invalid")).toHaveLength(4);
    const none = build({ "src/a.ts": times(3, "no-results") });
    expect(none.s.error?.causes).toContain("WF-E321");
    expect(none.report.mutants.some(isCountedAsMissed)).toBe(false);
  });

  it("the hook's notice says they gave no result, not that the tests missed them", () => {
    const { report } = build({
      "src/a.ts": [...times(24, "killed"), "survived", ...times(11, "budget")],
    });
    const lines = detailLines(report, null);
    expect(lines.filter((l) => l.includes("a break no test caught"))).toEqual([
      expect.stringMatching(/^1 changed line with a break no test caught/),
    ]);
    expect(lines.some((l) => /with a break that gave no result, counted as missed/.test(l))).toBe(
      true,
    );
  });
});

describe("PS-80: counting unknowns as missed adds scored breaks, so it can look better", () => {
  const RANK = { pass: 0, warn: 1, fail: 2 } as const;
  const small = (k: number, m: number, u: number, kind: Kind = "inconsistent"): Files => ({
    "src/a.ts": [...times(k, "killed"), ...times(m, "survived"), ...times(u, kind)],
  });

  it.each([
    { k: 8, thresholds: { minMutants: 10 } },
    { k: 3, thresholds: { minMutants: 5, warnBelow: 0.6 } },
    { k: 6, thresholds: { minMutants: 8, warnBelow: 0.7 } },
  ])("$k caught, 1 survived, 1 without a result, $thresholds: stays WARN", ({ k, thresholds }) => {
    // Left out it is WARN below minMutants; counted as missed it reaches the minimum and passes.
    const all = { ...thresholds, failBelow: 0.5 };
    expect(build(small(k, 2, 0), { thresholds: all }).s.verdict).toBe("pass");
    const { s, notices } = build(small(k, 1, 1), { thresholds: all });
    expect(s).toMatchObject({ verdict: "warn", caught: k, scored: k + 1, error: null });
    expect(notices.map((n) => n.code)).toEqual(["WF-W210"]);
  });

  it("where those two verdicts lead to different exits, the run is not measured", () => {
    const { s } = build(small(8, 1, 1), { failOn: "warn", thresholds: { minMutants: 10 } });
    expect(s.error?.code).toBe("WF-E307");
  });

  it("the shown verdict is never milder than with the unknowns left out or missed", () => {
    const settings = [
      {},
      { minMutants: 10 },
      { minMutants: 5, warnBelow: 0.6, failBelow: 0.5 },
      { minMutants: 8, warnBelow: 0.7 },
      { minMutants: 3, warnBelow: 0.9, failBelow: 0.3 },
    ];
    let shown = 0;
    for (const thresholds of settings) {
      for (const kind of ["inconsistent", "budget", "unstable-kill"] as const) {
        for (let k = 1; k <= 10; k++) {
          for (let m = 0; m <= 2; m++) {
            for (let u = 1; u <= 3; u++) {
              const { s } = build(small(k, m, u, kind), { thresholds });
              if (s.error !== null) {
                continue;
              }
              shown++;
              const out = build(small(k, m, 0), { thresholds }).s.verdict as Verdict;
              const low = build(small(k, m + u, 0), { thresholds }).s.verdict as Verdict;
              const worst = Math.max(RANK[out], RANK[low]);
              const at = JSON.stringify({ thresholds, kind, k, m, u, out, low });
              expect(RANK[s.verdict as Verdict], at).toBe(worst);
            }
          }
        }
      }
    }
    expect(shown).toBeGreaterThan(500);
  }, 60_000);
});

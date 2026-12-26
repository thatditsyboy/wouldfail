/**
 * P4-D15: every not-run mutant and every unconfirmed suspicious kill is decided both ways. All
 * survived (pessimistic) against not-run left out and unconfirmed kills killed (optimistic); when
 * the decision the context makes differs, the run is WF-E307, otherwise it is reported as it is
 * with the WF-W210 notice. Mutants never selected (sampling, the cap) are not unknowns.
 */
import { describe, expect, it } from "vitest";
import { RUNTIME_INVALID as CLASSIFIER_REASONS } from "../../../src/classify/status.ts";
import type { MutantStatus } from "../../../src/core/mutant-types.ts";
import { UNCONFIRMED_KILL } from "../../../src/core/mutant-types.ts";
import type { Verdict } from "../../../src/core/report-types.ts";
import type { Context } from "../../../src/core/types.ts";
import { buildReport, hookBlocks } from "../../../src/report/index.ts";
import type { MutantOutcome, ReportInput } from "../../../src/report/input.ts";
import { FAILED_BEFORE_LOAD, MAY_HIDE_SURVIVOR } from "../../../src/report/uncertain.ts";
import { RUNTIME_INVALID } from "../../../src/score/causes.ts";
import { checkReport, measured, mutantRecords, outcome } from "../../harness/report.ts";

type First = MutantStatus | "budget" | "unconfirmed" | "unfinished";

interface Shape {
  readonly first: Readonly<Record<string, readonly First[]>>;
  /** Escalations: their outcome, or `dropped` for one the deadline stopped. */
  readonly escalations?: readonly ("killed" | "survived" | "dropped")[];
  readonly failOn?: "fail" | "warn";
  readonly mode?: "gate" | "observe";
  readonly context?: Context;
  /** The hook's `hook.blockOn`; set, the report compares the hook's block decision. */
  readonly blockOn?: "fail" | "warn";
  /** Why the dropped escalations were dropped, as the engine records it (droppedWhy). */
  readonly droppedWhy?: readonly ("time" | "canary" | "no-site")[];
}

const n = <const T extends string>(count: number, s: T): T[] =>
  Array.from({ length: count }, () => s);

function firstOutcome(s: First): MutantOutcome {
  if (s === "budget") {
    return outcome("not-run", { statusReason: "budget", durationMs: 0 });
  }
  if (s === "unconfirmed") {
    return outcome("not-run", { statusReason: UNCONFIRMED_KILL });
  }
  if (s === "unfinished") {
    return outcome("invalid", { statusReason: "inconsistent" });
  }
  return outcome(s);
}

function input(shape: Shape): ReportInput {
  const statuses = Object.fromEntries(
    Object.entries(shape.first).map(([f, list]) => [f, list.map(() => "killed" as const)]),
  );
  const base = measured(statuses);
  const { generation, execution, settings } = base;
  if (generation === null || execution === null) {
    throw new Error("measured() always has generation and execution");
  }
  const flat = Object.values(shape.first).flat();
  const outcomes = new Map<string, MutantOutcome>();
  generation.plan.mutants.forEach((m, i) => {
    const s = flat[i] ?? "killed";
    // A later job that never started records no outcome at all (the report reads `aborted`).
    if (s !== "not-run") {
      outcomes.set(m.id, firstOutcome(s));
    }
  });
  const escalations = shape.escalations ?? [];
  const reserve = mutantRecords(escalations.map(() => ({ file: "src/a.ts" }))).map((m, i) => ({
    ...m,
    id: `m${generation.plan.mutants.length + i + 1}`,
    fingerprint: `src/a.ts#negate#${i.toString(16).padStart(8, "0")}`,
  }));
  reserve.forEach((m, i) => {
    const s = escalations[i] ?? "killed";
    outcomes.set(
      m.id,
      s === "dropped"
        ? outcome("not-run", {
            statusReason: shape.droppedWhy?.includes("no-site") ? "no-canary-site" : "deadline",
            escalated: true,
            durationMs: 0,
          })
        : outcome(s, { escalated: true }),
    );
  });
  return {
    ...base,
    context: shape.context ?? "cli",
    settings: { ...settings, mode: shape.mode ?? "gate", failOn: shape.failOn ?? "fail" },
    ...(shape.blockOn === undefined
      ? {}
      : { decision: (v: Verdict) => hookBlocks(v, shape.blockOn ?? "warn") }),
    generation: { ...generation, plan: { ...generation.plan, reserve } },
    execution: {
      ...execution,
      outcomes,
      ...(shape.droppedWhy === undefined ? {} : { droppedWhy: shape.droppedWhy }),
    },
  };
}

function run(shape: Shape) {
  const built = buildReport(input(shape));
  expect(checkReport(built.report)).toEqual([]);
  return {
    s: built.report.summary,
    code: built.report.summary.error?.code ?? null,
    notices: built.advisories.map((a) => a.code),
    message: built.advisories[0]?.message ?? built.report.summary.error?.message ?? "",
  };
}

describe("P4-D15 unknowns decided both ways", () => {
  it("14/14 with 10 first-wave mutants not run (honest 14/24 FAIL) is WF-E307", () => {
    const r = run({ first: { "src/a.ts": [...n(14, "killed"), ...n(10, "budget")] } });
    expect(r.code).toBe("WF-E307");
    expect(r.s.verdict).toBe("error");
    expect(r.s.exitCode).toBe(3);
    expect(r.message).toContain("10 mutant(s) did not run");
  });

  it("16/24 with 8 dropped escalations (true 16/32 FAIL) is WF-E307", () => {
    const r = run({
      first: { "src/a.ts": [...n(16, "killed"), ...n(8, "survived")] },
      escalations: n(8, "dropped" as const),
    });
    expect(r.code).toBe("WF-E307");
    expect(r.s.exitCode).toBe(3);
  });

  it("24/24 with 12 dropped escalations exits 0 and reads WARN 24/36 (PE-62), with the notice", () => {
    const r = run({
      first: { "src/a.ts": n(24, "killed") },
      escalations: n(12, "dropped" as const),
    });
    expect(r.code).toBeNull();
    expect(r.s).toMatchObject({ verdict: "warn", caught: 24, scored: 36, exitCode: 0 });
    expect(r.notices).toEqual(["WF-W210"]);
    expect(r.message).toContain("12 mutant(s) did not run");
    // WF-W218 withdrawn (coordinator 2026-12-24): W210 says which came from the extra round.
    expect(r.message).toContain("12 of them from the extra round on fully caught lines");
  });

  it("a Python wave dropped for want of a canary site: its unknowns can never make a PASS", () => {
    // Coordinator ruling (option 2): the dropped breaks are P4-D15 unknowns, decided both ways.
    // 16/24 with 8 dropped: pessimistic 16/32 fails, so the decision differs: WF-E307.
    const flips = run({
      first: { "src/a.ts": [...n(16, "killed"), ...n(8, "survived")] },
      escalations: n(8, "dropped" as const),
      droppedWhy: ["no-site"],
    });
    expect(flips.code).toBe("WF-E307");
    expect(flips.s.verdict).not.toBe("pass");
    expect(flips.s.exitCode).toBe(3);
    expect(flips.message).toContain("no line in the extra round could take a check break");
    // Where the unknowns cannot change the outcome, the result stands with WF-W210 naming why.
    const stands = run({
      first: { "src/a.ts": n(24, "killed") },
      escalations: n(12, "dropped" as const),
      droppedWhy: ["no-site"],
    });
    // PE-62: 24/24 left out, 24/36 counted as missed. Both exit 0, so the report shows the WARN.
    expect(stands.s).toMatchObject({ verdict: "warn", caught: 24, scored: 36, exitCode: 0 });
    expect(stands.notices).toEqual(["WF-W210"]);
    expect(stands.message).toContain(
      "12 of them from the extra round on fully caught lines, dropped: no line in the extra round could take a check break",
    );
  });

  it("the 0.8 first-wave boundary: 20/25 with 5 dropped is the warn it could be, and the gate agrees", () => {
    // 20/25 = 0.8 → pass; with 5 dropped, 20/30 = 0.667 → warn: both exit 0 at failOn fail, so the report says warn (PE-62).
    const r = run({
      first: { "src/a.ts": [...n(20, "killed"), ...n(5, "survived")] },
      escalations: n(5, "dropped" as const),
    });
    expect(r.code).toBeNull();
    expect(r.s).toMatchObject({ verdict: "warn", caught: 20, scored: 30, exitCode: 0 });
    expect(r.notices).toEqual(["WF-W210"]);
    // One survivor more puts the first wave below 0.8 (19/25 warn), and 19/30 = 0.633 still
    // warns: same decision. With 7 dropped, 19/32 = 0.594 fails: WF-E307.
    const below = run({
      first: { "src/a.ts": [...n(19, "killed"), ...n(6, "survived")] },
      escalations: n(7, "dropped" as const),
    });
    expect(below.code).toBe("WF-E307");
  });

  it("failOn: warn compares exit 1 for a warn: 24/24 with 12 dropped is WF-E307", () => {
    const r = run({
      first: { "src/a.ts": n(24, "killed") },
      escalations: n(12, "dropped" as const),
      failOn: "warn",
    });
    expect(r.code).toBe("WF-E307");
  });

  it("not-run mutants and unconfirmed kills that flip the outcome only together are WF-E307", () => {
    // Alone, neither changes the exit (12/16 and 16/21 both warn, exit 0); together 12/21 fails.
    const r = run({
      first: { "src/a.ts": [...n(12, "killed"), ...n(5, "budget"), ...n(4, "unconfirmed")] },
    });
    expect(r.code).toBe("WF-E307");
    expect(r.message).toContain(
      "5 mutant(s) did not run and 4 suspicious kill(s) were not confirmed",
    );
  });

  it("an unconfirmed kill that cannot change the outcome is reported with the notice", () => {
    const r = run({ first: { "src/a.ts": [...n(20, "killed"), ...n(1, "unconfirmed")] } });
    expect(r.code).toBeNull();
    expect(r.s.verdict).toBe("pass");
    expect(r.notices).toEqual(["WF-W210"]);
    expect(r.message).toContain("1 suspicious kill(s) were not confirmed");
  });

  it("a monorepo job that never started counts: its mutants are unknowns", () => {
    const r = run({ first: { "src/a.ts": n(10, "killed"), "src/b.ts": n(9, "not-run") } });
    expect(r.code).toBe("WF-E307");
    expect(r.message).toContain("9 mutant(s) did not run");
  });

  it("the hook compares its block: a warn blocks at the default blockOn, not at blockOn fail", () => {
    const shape: Shape = {
      first: { "src/a.ts": n(24, "killed") },
      escalations: n(12, "dropped" as const),
      context: "hook",
      blockOn: "warn",
    };
    // The hook always exits 0, so only its block decision can tell the two cases apart.
    expect(run(shape).code).toBe("WF-E307");
    const lenient = run({ ...shape, blockOn: "fail" });
    expect(lenient.code).toBeNull();
    expect(lenient.notices).toEqual(["WF-W210"]);
  });

  it("observe mode compares the gate too: its verdict must not read PASS for a hidden FAIL", () => {
    const r = run({
      first: { "src/a.ts": [...n(14, "killed"), ...n(10, "budget")] },
      context: "action",
      mode: "observe",
    });
    expect(r.code).toBe("WF-E307");
  });

  it("the 50% not-run rule stays: half the selection not run is WF-E307 whatever the decision", () => {
    const r = run({
      first: { "src/a.ts": [...n(15, "killed"), ...n(15, "budget")] },
    });
    expect(r.code).toBe("WF-E307");
    expect(r.message).toContain("did not run before the budget ran out");
  });

  describe.each(["pkg/a.py", "src/a.ts"])(
    "PE-59: runs that ended without all their tests are unknown too, %s",
    (file) => {
      it("a pass that they could turn into a fail is WF-E307, and the text blames no budget", () => {
        const r = run({ first: { [file]: [...n(7, "killed"), ...n(5, "unfinished")] } });
        expect(r.code).toBe("WF-E307");
        expect(r.message).toContain("5 mutant(s) gave no usable result (5 inconsistent)");
        expect(r.message).not.toContain("budget");
      });
      it("where they cannot change the outcome the score stays, with the notice", () => {
        const r = run({ first: { [file]: [...n(27, "killed"), ...n(3, "unfinished")] } });
        expect(r.code).toBeNull();
        expect(r.s).toMatchObject({ verdict: "pass", caught: 27, scored: 27 });
        expect(r.notices).toEqual(["WF-W210"]);
      });
      it("never a better decision than when they counted as survived, for every mix of 12", () => {
        for (let killed = 0; killed <= 12; killed++) {
          for (let open = 0; open + killed <= 12; open++) {
            const rest = n(12 - killed - open, "survived");
            const of = (s: First) =>
              run({ first: { [file]: [...n(killed, "killed"), ...n(open, s), ...rest] } }).s;
            const before = of("survived");
            const after = of("unfinished");
            expect(after.exitCode, `${killed} killed, ${open} open`).toBeGreaterThanOrEqual(
              before.exitCode,
            );
          }
        }
      });
      it("budget and unfinished runs together name both", () => {
        const r = run({
          first: { [file]: [...n(14, "killed"), ...n(5, "budget"), ...n(5, "unfinished")] },
        });
        expect(r.code).toBe("WF-E307");
        expect(r.message).toContain(
          "5 mutant(s) did not run before the budget ran out; 5 mutant(s) gave no usable result (5 inconsistent)",
        );
      });
    },
  );

  describe("PE-60 and PE-61: a run without a usable result is unknown when it may hide a survivor", () => {
    const mix = (
      killed: number,
      survived: number,
      reasons: readonly string[],
      context: Context = "cli",
    ) => {
      const base = input({
        first: { "src/a.ts": n(killed + survived + reasons.length, "killed") },
        context,
        ...(context === "hook" ? { blockOn: "warn" as const } : {}),
      });
      const mutants = base.generation?.plan.mutants ?? [];
      const outcomes = new Map(
        mutants.map((m, i): [string, MutantOutcome] => [
          m.id,
          i < killed
            ? outcome("killed")
            : i < killed + survived
              ? outcome("survived")
              : outcome("invalid", { statusReason: reasons[i - killed - survived] ?? null }),
        ]),
      );
      const execution = base.execution;
      if (execution === null) {
        throw new Error("no execution");
      }
      return buildReport({ ...base, execution: { ...execution, outcomes } }).report.summary;
    };
    it("4 caught of 8 with 2 of the misses unusable is WF-E307, not 4 of 6", () => {
      const s = mix(4, 2, ["no-results", "not-loaded"]);
      expect(s.error?.code).toBe("WF-E307");
      expect(s.error?.message).toContain(
        "2 mutant(s) gave no usable result (1 no-results, 1 not-loaded)",
      );
      expect(s.error?.message).not.toContain("budget");
    });
    it("7 caught and 1 unusable keeps its verdict", () => {
      expect(mix(7, 0, ["no-results"])).toMatchObject({ verdict: "pass", caught: 7, scored: 7 });
    });
    it("a mutant found invalid when it was generated is not unknown", () => {
      expect(mix(4, 2, ["syntax", "syntax"]).error).toBeNull();
    });
    it("every runtime reason is on exactly one list, and only the first list is unknown", () => {
      const both = [...MAY_HIDE_SURVIVOR, ...FAILED_BEFORE_LOAD].sort();
      expect(both).toEqual([...CLASSIFIER_REASONS].sort());
      expect([...RUNTIME_INVALID].sort()).toEqual([...CLASSIFIER_REASONS].sort());
      for (const reason of MAY_HIDE_SURVIVOR) {
        expect(mix(4, 2, [reason, reason]).error?.code, reason).toBe("WF-E307");
      }
      for (const reason of FAILED_BEFORE_LOAD) {
        expect(mix(4, 2, [reason, reason]).error, reason).toBeNull();
      }
    });
    it("ts-jest in the hook: 4 caught and 2 that do not type-check stay a pass", () => {
      const typed = mix(4, 0, ["failed-without-load", "failed-without-load"], "hook");
      expect(typed).toMatchObject({ verdict: "pass", error: null });
      expect(mix(4, 0, ["no-results", "no-results"], "hook").error?.code).toBe("WF-E307");
    });
    it("an unstable kill was caught once: killed at best, survived at worst", () => {
      // 5 of 10 is a FAIL whatever it is; left out it would be too. 5 caught, 3 not, 1 unstable:
      // 6 of 9 (WARN) at best and 5 of 9 (FAIL) at worst, so the gate cannot tell.
      expect(mix(5, 5, ["unstable-kill"]).error).toBeNull();
      expect(mix(5, 3, ["unstable-kill"]).error?.code).toBe("WF-E307");
      // 5 caught, 4 not, 1 unstable: 6 of 10 (WARN) at best. Left out, 5 of 9 (FAIL) would have
      // hidden that the two decisions differ.
      expect(mix(5, 4, ["unstable-kill"]).error?.code).toBe("WF-E307");
    });
  });

  it("mutants never selected (sampling or the cap) are not unknowns", () => {
    const base = input({ first: { "src/a.ts": n(10, "killed") } });
    const generation = base.generation;
    if (generation === null) {
      throw new Error("unreachable");
    }
    const extra = mutantRecords(
      Array.from({ length: 11 }, () => ({ file: "src/a.ts" as const })),
    ).slice(10);
    const unselected = { ...extra[0], id: "m99" } as (typeof generation.plan.mutants)[number];
    const plan = {
      ...generation.plan,
      mutants: [...generation.plan.mutants, unselected],
      notSampled: ["src/a.ts#boundary#000000ff"],
    };
    const built = buildReport({ ...base, generation: { ...generation, plan } });
    expect(built.report.summary.error).toBeNull();
    expect(built.advisories).toEqual([]);
  });
});

/**
 * PR-3A-12 as ruled (PLAN §3.6.19): escalated mutants are reported with `escalated: true` and
 * count in the score; one the deadline stopped is reported `not-run/deadline` and stays out of
 * the score and the WF-E307 share, but P4-D15 decides it both ways.
 */
import { describe, expect, it } from "vitest";
import { buildReport } from "../../../src/report/index.ts";
import { checkReport, measured, mutantRecords, outcome } from "../../harness/report.ts";

function withEscalations(statuses: readonly ("killed" | "survived" | "not-run")[]) {
  const base = measured({ "src/a.ts": ["killed", "killed", "killed", "killed", "killed"] });
  const generation = base.generation;
  const execution = base.execution;
  if (generation === null || execution === null) {
    throw new Error("measured() always has generation and execution");
  }
  const reserve = mutantRecords(statuses.map(() => ({ file: "src/a.ts" }))).map((m, i) => ({
    ...m,
    id: `m${generation.plan.mutants.length + i + 1}`,
    fingerprint: `src/a.ts#negate#${i.toString(16).padStart(8, "0")}`,
  }));
  const outcomes = new Map(execution.outcomes);
  reserve.forEach((m, i) => {
    const status = statuses[i] ?? "killed";
    outcomes.set(
      m.id,
      status === "not-run"
        ? outcome("not-run", { statusReason: "deadline", escalated: true, durationMs: 0 })
        : outcome(status, { escalated: true }),
    );
  });
  return {
    ...base,
    generation: { ...generation, plan: { ...generation.plan, reserve } },
    execution: { ...execution, outcomes },
  };
}

describe("escalated mutants in the report", () => {
  it("an escalated survivor is listed and counts in the score", () => {
    const { report } = buildReport(withEscalations(["survived"]));
    expect(checkReport(report)).toEqual([]);
    const escalated = report.mutants.filter((m) => m.escalated);
    expect(escalated.map((m) => [m.id, m.status])).toEqual([["m6", "survived"]]);
    expect(report.summary.scored).toBe(6);
    expect(report.summary.caught).toBe(5);
  });

  it("an escalation the deadline stopped is reported as not-run/deadline, outside the score", () => {
    const { report } = buildReport(
      withEscalations(["not-run", "not-run", "not-run", "not-run", "not-run", "not-run"]),
    );
    expect(checkReport(report)).toEqual([]);
    const stopped = report.mutants.filter((m) => m.escalated);
    expect(stopped).toHaveLength(6);
    for (const m of stopped) {
      expect(m.status).toBe("not-run");
      expect(m.statusReason).toBe("deadline");
    }
    // Six stopped escalations against five selected mutants: not the 50% share, but P4-D15
    // decides them both ways, and 5/11 fails where 5/5 passes: WF-E307.
    expect(report.summary.error?.code).toBe("WF-E307");
    expect(report.summary.error?.causes).toEqual(["WF-E307"]);
  });

  it("P4-D15: a stopped escalation that cannot change the exit keeps the score, with WF-W210", () => {
    const built = buildReport(withEscalations(["not-run"]));
    // 5/5 passes; 5/6 = 0.83 still passes.
    expect(built.report.summary.error).toBeNull();
    expect(built.report.summary.scored).toBe(5);
    expect(built.report.summary.score).toBe(1);
    expect(built.advisories.map((a) => a.code)).toEqual(["WF-W210"]);
  });

  it("dispatched mutants are never marked escalated", () => {
    const { report } = buildReport(withEscalations(["killed"]));
    expect(report.mutants.filter((m) => !m.escalated)).toHaveLength(5);
  });
});

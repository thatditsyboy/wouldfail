/**
 * PE-28: changed code that runs and gave nothing to score is `unmeasured` in every consumer of the
 * verdict, never a pass. Uncovered mutants are misses, and a change with nothing that runs stays
 * "nothing to check".
 */
import { describe, expect, it } from "vitest";
import { invariantProblem } from "../../../src/action/artifact.ts";
import { appendable, NO_BREAKS_BADGE } from "../../../src/action/badge.ts";
import { trustsVerdict } from "../../../src/action/comment.ts";
import { decideGate, outputsOf } from "../../../src/action/gate.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { outcomeFromReport } from "../../../src/hook/outcome.ts";
import { renderAgent } from "../../../src/report/agent.ts";
import type { ReportInput } from "../../../src/report/input.ts";
import { renderMarkdown } from "../../../src/report/markdown.ts";
import { buildReport } from "../../../src/report/model.ts";
import { renderPretty } from "../../../src/report/pretty.ts";
import { settleUnknowns } from "../../../src/report/uncertain.ts";
import { verdictWord } from "../../../src/report/views.ts";
import { hookBlocks } from "../../../src/score/exit.ts";
import { checkReport, measured, reportInput } from "../../harness/report.ts";

type File = Readonly<Record<string, Parameters<typeof measured>[0][string]>>;

/** `measured`, with files that got no mutant; `inert` ones hold nothing that runs. */
function report(
  files: File,
  extra: { inert?: readonly string[]; on?: boolean; input?: Partial<ReportInput> } = {},
): ReportV1 {
  const base = measured(files, extra.input ?? {});
  // The planner excludes these before any run, so they are never dispatched.
  const excluded = (m: { readonly id: string }) =>
    ["equivalent", "ignored"].includes(base.execution?.outcomes.get(m.id)?.status ?? "");
  const generation =
    base.generation === null
      ? null
      : {
          ...base.generation,
          plan: {
            ...base.generation.plan,
            dispatch: base.generation.plan.mutants.filter((m) => !excluded(m)).map((m) => m.id),
            mutants: base.generation.plan.mutants.map((m) =>
              excluded(m)
                ? {
                    ...m,
                    status: base.execution?.outcomes.get(m.id)?.status ?? m.status,
                    statusReason: "pattern:clamp",
                  }
                : m,
            ),
          },
        };
  if (generation === null) {
    throw new Error("measured() gives a generation");
  }
  const input: ReportInput = {
    ...base,
    settings: { ...reportInput().settings, failOnUnmeasured: extra.on === true },
    generation: {
      ...generation,
      files: Object.entries(files).map(([path, list]) => ({
        path,
        mutants: list.length,
        uncovered: [],
        executable: extra.inert?.includes(path) !== true,
        reason: list.length === 0 ? "no mutable code" : null,
      })),
    },
  };
  const built = buildReport(input).report;
  expect(checkReport(built)).toEqual([]);
  expect(invariantProblem(built)).toBeNull();
  return built;
}

const all = (r: ReportV1) => ({
  agent: renderAgent(r),
  markdown: renderMarkdown(r),
  pretty: renderPretty(r, { color: false }),
});
const hook = (r: ReportV1) =>
  outcomeFromReport({
    report: r,
    policy: { maxRounds: 2, blockOn: "fail", notifyPass: true },
    reason: () => renderAgent(r),
    reportSha: "x",
    reportPath: null,
    repo: { lastSuccess: null } as never,
    blocks: (verdict, on) => hookBlocks(verdict, on) === "block",
  });
const gate = (r: ReportV1) =>
  decideGate({
    verdict: r.summary.verdict,
    errorClass: null,
    mode: "gate",
    failOn: "fail",
    failOnError: false,
    unmeasuredFails: r.summary.scoreVerdict === "unmeasured" && r.run.failOnUnmeasured,
  });

describe("nothing to break against could not measure (PE-28, WF-E307)", () => {
  const cannot = (r: ReportV1, code = "WF-E307") => {
    expect(r.summary).toMatchObject({ verdict: "error", exitCode: 3 });
    expect(r.summary.scoreVerdict).not.toBe("unmeasured");
    expect(r.summary.error?.code).toBe(code);
    for (const [format, text] of Object.entries(all(r))) {
      expect(text, format).toContain(code);
      expect(text, format).not.toMatch(/NO BREAKS TO RUN|PASS/);
    }
  };

  it("no mutant and no canary is unmeasured, exit 0: nothing was short", () => {
    const r = report(
      { "src/a.ts": [] },
      {
        input: {
          execution: {
            outcomes: new Map(),
            canaries: { count: 0, passed: 0 },
            anomalies: 0,
            noCoveringTests: [],
          },
        },
      },
    );
    expect(r.run.canaries).toEqual({ count: 0, passed: 0 });
    expect(r.summary).toMatchObject({ verdict: "unmeasured", exitCode: 0, error: null });
  });

  it("canaries that could not run are WF-E307, also beside a file with nothing to break", () => {
    const message = "only 0 of 2 pool canaries could be placed";
    const errors = [{ code: "WF-E307" as const, message }];
    cannot(report({ "src/a.ts": [], "src/b.ts": ["killed"] }, { input: { errors } }));
    cannot(report({ "src/a.ts": [], "src/b.ts": ["not-run"] }, { input: { errors } }));
  });

  /** Changed code whose every break the planner rejected: `invalid` as invalid source (syntax). */
  const planned = (statuses: Record<string, readonly ("invalid" | "equivalent" | "killed")[]>) => {
    const base = measured(statuses);
    const { generation, execution } = base;
    if (generation === null || execution === null) {
      throw new Error("measured() has generation and execution");
    }
    const flat = Object.values(statuses).flat();
    const mutants = generation.plan.mutants.map((m, i) => {
      const status = flat[i] ?? "killed";
      return status === "killed"
        ? m
        : { ...m, status, statusReason: status === "invalid" ? "syntax" : "pattern:clamp" };
    });
    const dispatch = mutants.filter((_, i) => flat[i] === "killed").map((m) => m.id);
    const ran = new Map([...execution.outcomes].filter(([id]) => dispatch.includes(id)));
    const built = buildReport({
      ...base,
      generation: { ...generation, plan: { ...generation.plan, mutants, dispatch } },
      execution: { ...execution, outcomes: ran },
    }).report;
    expect(checkReport(built)).toEqual([]);
    return built;
  };

  it.each([
    ["every break is invalid source", { "src/a.ts": ["invalid", "invalid"] }, 2],
    ["the rest are equivalent", { "src/a.ts": ["invalid", "equivalent"] }, 1],
    ["another file has nothing to break", { "src/a.ts": ["invalid"], "src/b.ts": [] }, 1],
  ] as const)(
    "P3B-6: %s is WF-E321, not a pass and not nothing to break",
    (_name, files, count) => {
      const r = planned(files);
      cannot(r, "WF-E321");
      expect(r.summary.error).toMatchObject({ class: "repo" });
      // It says whose fault it is, names the line and how to go on, in every format.
      const line = `src/a.ts:${r.mutants.find((m) => m.status === "invalid")?.line}`;
      for (const [format, text] of Object.entries(all(r))) {
        expect(text, format).toContain("wouldfail's fault, not yours");
        expect(text, format).toContain(line);
        expect(text, format).toContain("wouldfail-ignore-next-line");
        expect(text, format).toContain("report it as a wouldfail bug");
        expect(text, format).not.toContain("No breaks to run in");
      }
      expect(r.summary.excluded.invalid).toBe(count);
      // No test ran, so nothing may say that the baseline passed.
      expect(all(r).pretty).not.toContain("tests pass on the unmodified code");
    },
  );

  it("some breaks invalid beside scored ones stays measured, and every format counts them", () => {
    const r = planned({ "src/a.ts": ["killed", "killed", "invalid"] });
    expect(r.summary).toMatchObject({ verdict: "pass", scored: 2, error: null });
    expect(all(r).agent).toContain("1 invalid breaks were not scored.");
    expect(all(r).markdown).toContain("1 invalid, not scored.");
    expect(all(r).pretty).toContain("invalid 1");
    expect(all(r).pretty).toContain("tests pass on the unmodified code");
  });

  it("a selected mutant that did not run is never nothing to break", () => {
    cannot(report({ "src/a.ts": [], "src/b.ts": ["not-run"] }));
    // Fewer than half not run, and nothing scored: n = 0 after mutants ran is WF-E321 (OQ-12).
    const mixed = report({ "src/a.ts": [], "src/b.ts": ["invalid", "invalid", "not-run"] });
    cannot(mixed, "WF-E321");
    // The unknowns rule alone also refuses it, whatever the decision function says.
    const { cause } = settleUnknowns(
      mixed.mutants,
      new Set(mixed.mutants.map((m) => m.id)),
      () => "unmeasured",
      () => "exit 0",
    );
    expect(cause?.code).toBe("WF-E307");
  });
});

describe("nothing measured", () => {
  it.each([
    ["no mutant at all", { "src/a.ts": [] }, "no break fits the changed lines"],
    [
      "all equivalent",
      { "src/a.ts": ["equivalent", "equivalent"] },
      "every break was equivalent or suppressed",
    ],
    ["all suppressed", { "src/a.ts": ["ignored"] }, "every break was equivalent or suppressed"],
  ] as const)("%s: every format says so and names the file", (_name, files, reason) => {
    const r = report(files);
    expect(r.summary).toMatchObject({
      verdict: "unmeasured",
      scoreVerdict: "unmeasured",
      score: null,
      scored: 0,
      exitCode: 0,
      error: null,
    });
    for (const [format, text] of Object.entries(all(r))) {
      expect(text, format).toContain("NO BREAKS TO RUN");
      expect(text, format).toContain("src/a.ts");
      expect(text, format).toContain(reason);
      expect(text, format).not.toMatch(/PASS|Every break was caught|nothing to check/);
    }
    expect(gate(r).fail).toBe(false);
    expect(hook(r)).toMatchObject({ kind: "pass", reason: null });
    expect(hook(r).summary).toContain("NO BREAKS TO RUN");
    expect(hook(r).details.join("\n")).toContain("src/a.ts");
    expect(appendable(r)).toBe(false);
    expect(NO_BREAKS_BADGE).toMatchObject({ message: "no breaks to run", color: "lightgrey" });
    expect(outputsOf(r, null)[0]).toEqual(["verdict", "unmeasured"]);
  });

  it("failOnUnmeasured fails the gate, blocks the hook and never says there is nothing wrong", () => {
    const r = report({ "src/a.ts": [] }, { on: true });
    expect(r.summary).toMatchObject({ verdict: "unmeasured", exitCode: 1 });
    expect(gate(r).fail).toBe(true);
    expect(hook(r).kind).toBe("block");
    expect(hook(r).reason).toContain("do not add code only to be measured");
    expect(trustsVerdict({ ...r, run: { ...r.run, mode: "gate" } }, "failure")).toBe(true);
    expect(trustsVerdict(report({ "src/a.ts": [] }), "failure")).toBe(false);
    // Observe never fails.
    const observe = measured({ "src/a.ts": [] });
    const settings = {
      ...reportInput().settings,
      mode: "observe" as const,
      failOnUnmeasured: true,
    };
    expect(buildReport({ ...observe, settings }).exitCode).toBe(0);
  });

  it.each([
    ["warn", "warn", 0],
    ["error", "fail", 1],
  ] as const)(
    "a tamper %s sets the verdict; the text stays beside it",
    (severity, verdict, exit) => {
      const finding = {
        rule: "T09",
        severity,
        file: "src/a.ts",
        line: 1,
        baseLine: null,
        message: "a suppression was added",
        evidence: "x",
        fix: "remove it",
      };
      const r = report({ "src/a.ts": ["ignored"] }, { input: { tamper: [finding] } });
      expect(r.summary).toMatchObject({ verdict, scoreVerdict: "unmeasured", exitCode: exit });
      for (const [format, text] of Object.entries(all(r))) {
        expect(text, format).toContain("Nothing was measured");
        expect(text, format).toContain("T09");
      }
    },
  );

  it("a mixed change keeps its verdict, names the file, and never says all was caught", () => {
    const killed = ["killed", "killed", "killed", "killed", "killed"] as const;
    const r = report(
      { "src/a.ts": killed, "src/b.ts": [], "src/types.ts": [] },
      { inert: ["src/types.ts"] },
    );
    expect(r.summary).toMatchObject({ verdict: "pass", scoreVerdict: "pass", exitCode: 0 });
    for (const [format, text] of Object.entries(all(r))) {
      expect(text, format).toContain("No breaks to run in 1 other changed file: ");
      expect(text, format).toContain("src/b.ts");
      expect(text, format).not.toContain("Every break was caught");
      expect(text, format).not.toContain("NO BREAKS TO RUN");
    }
    expect(hook(r).details.join("\n")).not.toContain("src/b.ts");
    const many = Object.fromEntries("bcdefg".split("").map((c) => [`src/${c}.ts`, []]));
    const crowded = report({ "src/a.ts": killed, ...many });
    for (const [format, text] of Object.entries(all(crowded))) {
      const lines = text
        .split("\n")
        .filter((l) => l.includes("No breaks to run in 6 other changed files"));
      expect(lines, format).toHaveLength(1);
      expect(lines[0], format).toContain("src/d.ts");
      expect(lines[0], format).toContain("and 3 more");
      expect(lines[0], format).not.toContain("src/e.ts");
    }
    expect(r.files.find((f) => f.path === "src/types.ts")?.unmeasuredReason).toBeNull();
    expect(renderAgent(report({ "src/a.ts": killed }))).toContain("Every break was caught");
  });
});

describe("what is not `unmeasured`", () => {
  it("uncovered mutants are misses, alone or with equivalents, and stay in the list", () => {
    const six = Array.from({ length: 6 }, () => "uncovered" as const);
    for (const files of [{ "src/a.ts": six }, { "src/a.ts": [...six, "equivalent" as const] }]) {
      const r = report(files);
      expect(r.summary).toMatchObject({ verdict: "fail", score: 0, scored: 6, exitCode: 1 });
      expect(r.mutants.filter((m) => m.status === "uncovered")).toHaveLength(6);
      expect(r.files[0]?.unmeasuredReason).toBeNull();
    }
    // Fewer than minMutants: a warning, with the lines named.
    const small = report({ "src/a.ts": ["uncovered", "uncovered", "equivalent"] });
    expect(small.summary).toMatchObject({ verdict: "warn", score: 0, exitCode: 0 });
    for (const [format, text] of Object.entries(all(small))) {
      expect(text, format).toMatch(/src\/a\.ts.*1/s);
      expect(text, format).toMatch(/no test (runs|reaches)/i);
    }
  });

  it("some equivalent, some killed, none survived is a normal pass", () => {
    const r = report({ "src/a.ts": ["equivalent", "killed"] });
    expect(r.summary).toMatchObject({ verdict: "pass", scoreVerdict: "pass", score: 1 });
    expect(renderAgent(r)).toContain("Every break was caught");
  });

  it("a pass with a survivor does not say every break was caught", () => {
    const list = [...Array.from({ length: 9 }, () => "killed" as const), "survived" as const];
    const r = report({ "src/a.ts": list });
    expect(r.summary.verdict).toBe("pass");
    expect(renderAgent(r)).not.toContain("Every break was caught");
  });

  it("only types, comments or imports changed: nothing to check", () => {
    const r = report({ "src/a.ts": [] }, { inert: ["src/a.ts"] });
    expect(r.summary).toMatchObject({ verdict: "pass", score: null, exitCode: 0 });
    expect(verdictWord(r)).toBe("nothing to check");
    expect(renderAgent(r)).not.toContain("Every break was caught");
    expect(hook(r).kind).toBe("clean");
  });
});

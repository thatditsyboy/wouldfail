import { describe, expect, it } from "vitest";
import { annotationLine, annotationsFor } from "../../../src/action/annotations.ts";
import { WorkflowLog } from "../../../src/action/commands.ts";
import {
  type RenderContext,
  renderFixed,
  renderReport,
  STICKY_MARKER,
  trustsVerdict,
} from "../../../src/action/comment.ts";
import { codeSpan } from "../../../src/render/escape-markdown.ts";
import { workflowCommand } from "../../../src/render/escape-workflow.ts";
import { HEAD_SHA, makeReport } from "../../harness/action.ts";

const ctx: RenderContext = {
  serverUrl: "https://github.com",
  owner: "acme",
  repo: "widgets",
  headSha: HEAD_SHA,
  analyze: "success",
  stale: false,
  changedFiles: ["src/a.ts"],
  dropped: 0,
};

describe("escaping (SEC-10, SEC-15)", () => {
  it("code spans hold any text without rendering it", () => {
    expect(codeSpan("<img src=x onerror=alert(1)>")).toBe("`<img src=x onerror=alert(1)>`");
    expect(codeSpan("a`b")).toBe("``a`b``");
    expect(codeSpan("`x`")).toBe("`` `x` ``");
    expect(codeSpan("a|b", { table: true })).toBe("`a\\|b`");
    expect(codeSpan("line1\nline2‮")).toBe("`line1 line2\\u{202E}`");
  });

  it("workflow-command data and properties cannot break out (TC-SEC-012)", () => {
    // Controls become spaces, so `::error::` can never start a line of its own.
    expect(workflowCommand("warning", {}, "50%\r\n::error::x")).toBe(
      "::warning::50%25  ::error::x",
    );
    expect(workflowCommand("warning", {}, "a\nb")).not.toMatch(/[\r\n]/);
    expect(workflowCommand("warning", { file: "src/a,b:c.ts" }, "m")).toBe(
      "::warning file=src/a%2Cb%3Ac.ts::m",
    );
  });
});

describe("workflow log (N-PM-36, premortem m8)", () => {
  it("stop-commands comes first, and wouldfail's own commands wait for resume", () => {
    let out = "";
    const log = new WorkflowLog(
      (t) => {
        out += t;
      },
      (n) => Buffer.alloc(n, 7),
    );
    log.stopCommands();
    log.warning("ours");
    const before = out;
    log.resume();
    expect(before).toMatch(/^::stop-commands::[0-9a-f]{48}\n$/);
    const token = /::stop-commands::([0-9a-f]+)/.exec(out)?.[1] ?? "";
    expect(out.split("\n")).toEqual([
      `::stop-commands::${token}`,
      `::${token}::`,
      "::warning title=wouldfail::ours",
      "",
    ]);
  });
});

describe("annotations (FR-62, FR-109, W-27, N-W18)", () => {
  it("TC-ACT-009 at most 10 warning and 10 error annotations", () => {
    const report = makeReport({
      mutants: Array.from({ length: 15 }, (_, i) => ({
        status: "survived" as const,
        line: 20 + i,
      })),
      tamper: Array.from({ length: 12 }, (_, i) => ({ line: i + 1 })),
    });
    const all = annotationsFor(report, new Map());
    expect(all.filter((a) => a.level === "warning")).toHaveLength(10);
    expect(all.filter((a) => a.level === "error")).toHaveLength(10);
  });

  it("TC-ACT-010 titles, message shape and the first changed line inside the anchor", () => {
    const report = makeReport({
      mutants: [{ status: "survived", line: 21, anchor: [20, 24], operator: "boundary" }],
      tamper: [{ rule: "T05", line: 9 }],
    });
    const [tamper, survivor] = annotationsFor(report, new Map([["src/a.ts", [3, 22, 23]]]));
    expect(tamper?.title).toBe("wouldfail: T05 tautological assertion");
    expect(survivor?.title).toBe("wouldfail: not noticed (boundary)");
    expect(survivor?.line).toBe(22);
    expect(survivor?.message).toBe("a > b → a >= b · ran a.test.ts (1) (operator on line 21)");
    expect(survivor?.message.length).toBeLessThanOrEqual(300);
  });

  it("N-W18 annotation lines are head lines: the anchor start when no changed line is known", () => {
    const [m] = makeReport({ mutants: [{ status: "survived", line: 20 }] }).mutants;
    expect(m === undefined ? 0 : annotationLine(m, [20])).toBe(20);
  });
});

describe("comment and summary (FR-121, BT-7, R-PM4, R-PM8, SEC-62)", () => {
  const fail = makeReport({
    mutants: [{ status: "survived" }, { status: "killed" }, { status: "uncovered", line: 30 }],
    verdict: "fail",
  });

  it("TC-ACT-012 observe mode says FAIL ... (observe mode, not blocking), verdict word first", () => {
    const body = renderReport(fail, ctx, true);
    expect(body.startsWith(`${STICKY_MARKER}\n<!-- wouldfail:head ${HEAD_SHA} -->\n`)).toBe(true);
    expect(body).toContain(
      "### wouldfail: FAIL 🔴 · test strength 1/3 (33%) (observe mode, not blocking)",
    );
    expect(body).toContain(`https://github.com/acme/widgets/blob/${HEAD_SHA}/src/a.ts#L10`);
  });

  it("TC-ACT-017 / BT-7 an error is NOT MEASURED with reason and fix, never PASS", () => {
    for (const cls of ["repo", "environment"] as const) {
      const body = renderReport(makeReport({ error: { code: "WF-E314", class: cls } }), ctx, false);
      expect(body).toContain("NOT MEASURED ⚪ · `WF-E314`");
      expect(body).toContain("Fix: ");
      expect(body).not.toMatch(/PASS|🟢/);
    }
  });

  it("N-PM-31 / R-PM8 a failed or cancelled analyze job never renders PASS", () => {
    const pass = makeReport({ mutants: [{ status: "killed" }] });
    for (const analyze of ["failure", "cancelled", "skipped", "unknown"] as const) {
      const body = renderReport(pass, { ...ctx, analyze }, true);
      expect(trustsVerdict(pass, analyze)).toBe(false);
      expect(body).toContain("NOT MEASURED");
      expect(body).not.toMatch(/PASS|🟢/);
    }
    expect(trustsVerdict(fail, "failure")).toBe(true);
  });

  it("D-M1 a failed analyze job vouches for warn only when the report's gate fails on warn", () => {
    const warn = (mode: "gate" | "observe", failOn: "fail" | "warn") =>
      makeReport({ mode, failOn, verdict: "warn", mutants: [{ status: "killed" }] });
    expect(trustsVerdict(warn("gate", "warn"), "failure")).toBe(true);
    expect(trustsVerdict(warn("gate", "fail"), "failure")).toBe(false);
    expect(trustsVerdict(warn("observe", "warn"), "failure")).toBe(false);
    expect(trustsVerdict(warn("gate", "warn"), "cancelled")).toBe(false);
  });

  it("TC-ACT-027 the advisory banner names the CI and config files from the PR file list", () => {
    const body = renderReport(
      fail,
      { ...ctx, changedFiles: ["src/a.ts", "vitest.config.ts"] },
      true,
    );
    expect(body).toContain("> **Advisory:** This PR changes CI or test configuration");
    expect(body).toContain("`vitest.config.ts`");
    expect(
      renderReport(fail, { ...ctx, changedFiles: ["src/a.ts", "package.json"] }, true),
    ).not.toContain("Advisory");
  });

  it("TC-SEC-011 stays within 60,000 characters with 5,000 long survivor rows", () => {
    const huge = makeReport({
      mutants: Array.from({ length: 5000 }, (_, i) => ({
        status: "survived" as const,
        line: i + 1,
        file: `src/${"n".repeat(150)}.ts`,
      })),
      files: [`src/${"n".repeat(150)}.ts`],
    });
    const body = renderReport(huge, { ...ctx, changedFiles: [`src/${"n".repeat(150)}.ts`] }, true);
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toMatch(/…and \d+ more/);
  });

  it("TC-ACT-020 / TC-ACT-021 fixed texts", () => {
    expect(renderFixed("nothing", ctx, true)).toContain("Nothing to check in this push");
    expect(renderFixed("invalid", ctx, true)).toContain("could not be validated");
    expect(renderFixed("missing", { ...ctx, analyze: "failure" }, false)).toContain("NOT MEASURED");
  });
});

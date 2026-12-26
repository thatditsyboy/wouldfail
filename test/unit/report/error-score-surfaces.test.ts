// TC-SCR-034: a report whose verdict is "error" shows no score on any surface, and what did run
// shows only as counts (caught, run of planned). One case per surface, so each can go red alone:
// JSON, last-report.json, the Action outputs, pretty, markdown, agent text, the hook reason, the
// Action comment and job summary, and the badge; plus WF-E321 and WF-E326 in JSON and agent text.
import { describe, expect, it } from "vitest";
import { appendable, badgeFor, type History } from "../../../src/action/badge.ts";
import { type RenderContext, renderReport } from "../../../src/action/comment.ts";
import { outputsOf } from "../../../src/action/gate.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { renderHookMessage } from "../../../src/hook/message.ts";
import {
  buildReport,
  renderAgent,
  renderJson,
  renderMarkdown,
  renderPretty,
} from "../../../src/report/index.ts";
import { measured, reportInput } from "../../harness/report.ts";

/** WF-E307 after 3 of 6 breaks ran: 2 caught, 1 survived, so an old score would read 2/3. */
function stopped(): ReportV1 {
  const report = buildReport(
    measured({ "src/a.ts": ["killed", "killed", "survived", "not-run", "not-run", "not-run"] }),
  ).report;
  expect(report.summary.verdict).toBe("error");
  expect(report.summary.error?.code).toBe("WF-E307");
  expect(report.summary.scored).toBe(3);
  return report;
}

const CTX: RenderContext = {
  serverUrl: "https://github.com",
  owner: "o",
  repo: "r",
  headSha: "a".repeat(40),
  analyze: "success",
  stale: false,
  changedFiles: null,
  dropped: 0,
};

/** No number that reads as a score: no percent, no caught/scored ratio, no "test strength N". */
function expectNoScore(text: string): void {
  expect(text).not.toMatch(/\d\s*%/);
  expect(text).not.toMatch(/\b2\s*\/\s*3\b/);
  expect(text).not.toMatch(/0\.6\d/);
  expect(text).not.toMatch(/(test strength|score)\D{0,3}\d/i);
  expect(text).toMatch(/NOT MEASURED/);
}

/** The run-of-planned count from the WF-E307 message. */
const RAN = /3 of 6 selected mutants did not run/;

describe("TC-SCR-034: no score on an error report, on every surface", () => {
  it("JSON: summary.score is null and the counts stay", () => {
    const json = JSON.parse(renderJson(stopped())) as ReportV1;
    expect(json.summary.score).toBeNull();
    expect(json.summary).toMatchObject({ caught: 2, scored: 3, excluded: { notRun: 3 } });
  });

  it("last-report.json (the hook's copy, written as JSON.stringify of the report): score null", () => {
    const written = JSON.parse(`${JSON.stringify(stopped(), null, 2)}\n`) as ReportV1;
    expect(written.summary.score).toBeNull();
    expect(written.summary.caught).toBe(2);
  });

  it("Action outputs: score is empty", () => {
    expect(Object.fromEntries(outputsOf(stopped(), null))["score"]).toBe("");
  });

  it("pretty: no score; counts as caught and run of planned", () => {
    const text = renderPretty(stopped(), { color: false });
    expectNoScore(text.replace(/canaries \d+\/\d+ passed/, ""));
    expect(text).toMatch(/caught 2 · survived 1/);
    expect(text).toMatch(RAN);
  });

  it("markdown: no score", () => {
    expectNoScore(renderMarkdown(stopped()));
  });

  it("agent text: no score; run of planned in the error line", () => {
    const text = renderAgent(stopped());
    expectNoScore(text);
    expect(text).toMatch(RAN);
  });

  it("hook reason: no score; run of planned in the error line", () => {
    const text = renderHookMessage(stopped(), {
      round: { current: 1, max: 3 },
      reportPath: ".git/wouldfail/last-report.json",
    });
    expectNoScore(text);
    expect(text).toMatch(RAN);
  });

  it("Action comment (sticky) and job summary: no score", () => {
    for (const sticky of [true, false]) {
      expectNoScore(renderReport(stopped(), CTX, sticky));
    }
  });

  it("WF-E321 (nothing scored): JSON score null, agent text without a score", () => {
    const report = buildReport(
      reportInput({ errors: [{ code: "WF-E321", message: "no mutant could be scored" }] }),
    ).report;
    expect(report.summary.verdict).toBe("error");
    expect(report.summary.error?.code).toBe("WF-E321");
    expect((JSON.parse(renderJson(report)) as ReportV1).summary.score).toBeNull();
    expectNoScore(renderAgent(report));
  });

  it("WF-E326 (no Python for the tamper rules) after breaks ran: JSON score null, agent text without a score", () => {
    const report = buildReport(
      measured(
        { "src/a.ts": ["killed", "killed", "survived"] },
        { errors: [{ code: "WF-E326", message: "no Python 3.10 or newer for the tamper rules" }] },
      ),
    ).report;
    expect(report.summary.verdict).toBe("error");
    expect(report.summary.error?.causes).toContain("WF-E326");
    expect(report.summary.scored).toBe(3);
    expect((JSON.parse(renderJson(report)) as ReportV1).summary.score).toBeNull();
    expectNoScore(renderAgent(report));
  });

  it("badge: an error run never enters the history (badge-mode appends only appendable runs)", () => {
    const report = stopped();
    expect(appendable(report)).toBe(false);
    const history: History = {
      schemaVersion: 1,
      entries: [{ sha: "b".repeat(40), date: "2026-12-24", caught: 18, scored: 20 }],
    };
    expect(badgeFor(history, { warnBelow: 0.8, failBelow: 0.5 }).message).toBe("90%");
  });
});

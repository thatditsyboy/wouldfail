// TC-SCR-032: a report with verdict "error" never carries a score, whatever ran before it stopped.
// The counts of what did run stay (caught, scored, counts), and no output reads them as a score:
// JSON, pretty, markdown, agent text, the Action's outputs and results.json validation.
import { describe, expect, it } from "vitest";
import { parseArtifact } from "../../../src/action/artifact.ts";
import { outputsOf } from "../../../src/action/gate.ts";
import type { ErrorCode } from "../../../src/core/errors.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import {
  buildReport,
  renderAgent,
  renderJson,
  renderMarkdown,
  renderPretty,
} from "../../../src/report/index.ts";
import { checkReport, measured, reportInput } from "../../harness/report.ts";

/**
 * Breaks ran, then the run stopped on `code`. WF-E307 is the model's own rule (half the selection
 * not run); the others are causes the engine reports after mutants ran.
 */
function stoppedAfterRunning(code: ErrorCode): ReportV1 {
  const input =
    code === "WF-E307"
      ? measured({ "src/a.ts": ["killed", "killed", "survived", "not-run", "not-run", "not-run"] })
      : measured(
          { "src/a.ts": ["killed", "killed", "survived"] },
          { errors: [{ code, message: `recorded ${code}` }] },
        );
  return buildReport(input).report;
}

const STOPPED_LATE: ErrorCode[] = ["WF-E307", "WF-E312", "WF-E314", "WF-E330"];

describe("TC-SCR-032: score is null on every error report", () => {
  for (const code of STOPPED_LATE) {
    it(`${code} after some breaks ran: score null, the counts stay`, () => {
      const report = stoppedAfterRunning(code);
      expect(report.summary.verdict).toBe("error");
      expect(report.summary.error?.causes).toContain(code);
      expect(report.summary.score).toBeNull();
      expect(report.summary.scored).toBeGreaterThan(0);
      expect(checkReport(report)).toEqual([]);
      const json = JSON.parse(renderJson(report)) as ReportV1;
      expect(json.summary.score).toBeNull();
      // results.json with this shape is valid, and one that keeps a score is not.
      expect(parseArtifact(Buffer.from(renderJson(report))).kind).toBe("ok");
      const forged = { ...report, summary: { ...report.summary, score: 2 / 3 } };
      expect(parseArtifact(Buffer.from(JSON.stringify(forged)))).toMatchObject({
        kind: "invalid",
        problem: "summary.score does not match summary.scored and summary.verdict",
      });
      // No format reads the counts as a score.
      for (const text of [
        renderPretty(report, { color: false }),
        renderMarkdown(report),
        renderAgent(report),
      ]) {
        expect(text).not.toMatch(/test strength \d|\b2\/3\b|67%/);
        expect(text).toMatch(/NOT MEASURED/);
      }
      expect(Object.fromEntries(outputsOf(report, null))["score"]).toBe("");
    });
  }

  it("a stop before any break ran: score null", () => {
    const report = buildReport(
      reportInput({ errors: [{ code: "WF-E306", message: "red baseline" }] }),
    ).report;
    expect(report.summary.verdict).toBe("error");
    expect(report.summary.score).toBeNull();
    expect(report.summary.scored).toBe(0);
    expect(checkReport(report)).toEqual([]);
  });

  it("a measured run keeps its score", () => {
    const report = buildReport(measured({ "src/a.ts": ["killed", "survived"] })).report;
    expect(report.summary.verdict).not.toBe("error");
    expect(report.summary.score).toBe(0.5);
  });
});

// TC-REP-013 / N-W21 (ph6 part, OQ-06, R13): no report output names an absolute path, even when the
// interpreters live under the user's home; run.node and run.python carry name and version only.
import { describe, expect, it } from "vitest";
import {
  buildReport,
  type ReportInput,
  renderAgent,
  renderJson,
  renderMarkdown,
} from "../../../src/report/index.ts";
import { SCENARIOS } from "../../harness/scenarios.ts";

describe("TC-REP-013: no absolute paths in json, markdown or agent output", () => {
  it.each(Object.keys(SCENARIOS))("%s", (name) => {
    const input = (SCENARIOS[name] as () => ReportInput)();
    const report = buildReport({
      ...input,
      environment: {
        ...input.environment,
        node: "/home/qa-user/.nvm/versions/node/v22.18.0/bin/node",
        python: "/home/qa-user/.pyenv/versions/3.12.1/bin/python3",
        pythonVersion: "3.12.1",
      },
    }).report;
    expect(report.run.node).not.toContain("/");
    for (const text of [
      renderJson(report),
      renderMarkdown(report),
      renderMarkdown(report, {
        links: { server: "https://github.com", repo: "o/r", sha: "d".repeat(40) },
      }),
      renderAgent(report),
      renderAgent(report, { minimal: true }),
    ]) {
      expect(text).not.toContain("/home/qa-user");
      expect(text).not.toMatch(/(^|[\s"(`])\/(home|Users|root|tmp|var)\//m);
    }
  });
});

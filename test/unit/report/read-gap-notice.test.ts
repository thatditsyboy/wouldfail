// A FAIL that stands although some changed test files were never read by the tamper rules
// (WF-E326, WF-E327): every output format names the code, the files and the reason, so a reader of
// any one of them knows the tamper findings are not complete. The verdict stays FAIL.
import { describe, expect, it } from "vitest";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import {
  AGENT_BYTES,
  renderAgent,
  renderJson,
  renderMarkdown,
  renderPretty,
} from "../../../src/report/index.ts";
import { makeReport } from "../../harness/action.ts";

const E326 =
  "the tamper rules could not read 1 changed Python test file(s) (tests/test_a.py): no Python 3.10 or newer was found; the result is FAIL from the other files";
const E327 =
  "1 changed test file(s) could not be read by the tamper rules: web/b.test.ts does not parse; the result is FAIL from the other files";

function failWithGaps(): ReportV1 {
  const report = makeReport({
    verdict: "fail",
    mutants: [{ status: "survived" }, { status: "killed" }],
    tamper: [{}],
  });
  return {
    ...report,
    notices: [
      { code: "WF-E326", message: E326 },
      { code: "WF-E327", message: E327 },
    ],
  };
}

describe("read-gap notices on a FAIL", () => {
  it("json: the notices carry code and message, and the verdict is FAIL", () => {
    const parsed = JSON.parse(renderJson(failWithGaps())) as ReportV1;
    expect(parsed.summary.verdict).toBe("fail");
    expect(parsed.summary.error).toBeNull();
    expect(parsed.notices).toEqual([
      { code: "WF-E326", message: E326 },
      { code: "WF-E327", message: E327 },
    ]);
  });

  it("pretty: a Notices block names both codes with their files", () => {
    const text = renderPretty(failWithGaps(), { color: false });
    expect(text).toContain("Notices (2)");
    expect(text).toContain(`  notice  WF-E326  ${E326}`);
    expect(text).toContain("notice  WF-E327  1 changed test file(s) could not be read");
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/FAIL/);
  });

  it("markdown: the PR comment names both codes under the heading", () => {
    const text = renderMarkdown(failWithGaps());
    expect(text).toMatch(/^## .*FAIL/m);
    expect(text).toContain("**Notice** `WF-E326`");
    expect(text).toContain("tests/test_a.py");
    expect(text).toContain("**Notice** `WF-E327`");
    expect(text).toContain("web/b.test.ts");
  });

  it("agent: a trusted line says tamper findings may be missing, and NOTICE rows name the files", () => {
    const text = renderAgent(failWithGaps(), { maxBytes: AGENT_BYTES });
    expect(text).toMatch(/^## wouldfail: FAIL/);
    expect(text).toContain("Some changed test files were not read by the tamper rules");
    // The file names are repository content, so they sit in the data block only.
    const data = text.slice(text.indexOf("```"));
    expect(data).toContain("NOTICE WF-E326 | the tamper rules could not read");
    expect(data).toContain("NOTICE WF-E327 | 1 changed test file(s)");
    expect(text.slice(0, text.indexOf("```"))).not.toContain("tests/test_a.py");
  });

  it("agent minimal: the codes stay, the repository text goes", () => {
    const text = renderAgent(failWithGaps(), { minimal: true });
    expect(text).toContain("NOTICE WF-E326\n");
    expect(text).toContain("NOTICE WF-E327\n");
    expect(text).not.toContain("tests/test_a.py");
  });

  it("agent: an ordinary notice (WF-W209) is left to the hook output, not repeated", () => {
    const report = { ...failWithGaps(), notices: [{ code: "WF-W209", message: "node 20" }] };
    const text = renderAgent(report);
    expect(text).not.toContain("NOTICE");
    expect(text).not.toContain("were not read by the tamper rules");
  });
});

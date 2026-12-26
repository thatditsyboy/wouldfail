// PE-9 / BT-16: `wouldfail --format agent` fits in 3,500 bytes, cut at whole rows, the same
// budget as the hook's block reason (agents read either).
import { describe, expect, it } from "vitest";
import type { CliIo } from "../../../src/cli/io.ts";
import { renderAs } from "../../../src/cli/run.ts";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { AGENT_BYTES, buildReport, renderAgent } from "../../../src/report/index.ts";
import { SCENARIOS, scenario } from "../../harness/scenarios.ts";

const report = (name: string): ReportV1 => buildReport((SCENARIOS[name] as () => never)()).report;
const io = { env: {} } as unknown as CliIo;
const options = { flags: {} } as never;

describe("--format agent byte budget", () => {
  it.each(["many-survivors", "tamper-survivors", "escape-corpus"])("%s", (name) => {
    const r = report(name);
    const text = renderAs("agent", r, options, io);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(AGENT_BYTES);
    // Whole rows only: every data row is complete, and the dropped ones are counted.
    expect(text).toContain('"wouldfail-equivalent: <id> - <reason>"');
    if (Buffer.byteLength(renderAgent(r), "utf8") > AGENT_BYTES) {
      expect(text).toMatch(/^and \d+ more/m);
    }
  });

  it("the budget changes something: unbudgeted, 40 survivors are over 3,500 B", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      file: "src/backoff.ts",
      line: i + 1,
      operator: "boundary" as const,
      original: "<",
      replacement: "<=",
      lineText: [`if (${"é".repeat(60)}${i} < b) {`, `if (${"é".repeat(60)}${i} <= b) {`] as const,
      status: "survived" as const,
      tests: ["src/backoff.test.ts"],
    }));
    const r = buildReport(scenario(many)).report;
    expect(Buffer.byteLength(renderAgent(r), "utf8")).toBeGreaterThan(AGENT_BYTES);
    expect(Buffer.byteLength(renderAs("agent", r, options, io), "utf8")).toBeLessThanOrEqual(
      AGENT_BYTES,
    );
  });
});

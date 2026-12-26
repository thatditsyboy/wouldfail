// Pretty terminal rules gated in Phase 6: TC-REP-002 (no ANSI without colour), TC-REP-004 (no
// redraws), TC-REP-007 (width, never mid-token), TC-REP-009 (the recap is the last line), TC-REP-001
// (baseline line and next step), TC-SEC-007 (terminal escapes), TC-SEC-012 (no workflow command).
import { describe, expect, it } from "vitest";
import { columns } from "../../../src/render/escape.ts";
import { buildReport, renderPretty } from "../../../src/report/index.ts";
import {
  type MutantSpec,
  RETRY_MUTANTS,
  SCENARIO_NAMES,
  SCENARIOS,
  scenario,
} from "../../harness/scenarios.ts";

const reportOf = (name: string) => buildReport((SCENARIOS[name] as () => never)()).report;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for ESC.
const ESC = /\u001b/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for cursor movement.
const CURSOR = /\u001b\[\d*[ABCDEFGHJKST]/;
const visible = (line: string) => [...line].length;

describe("pretty in a terminal", () => {
  it("TC-REP-002 / TC-REP-004: no ANSI without colour, no carriage return or cursor movement", () => {
    for (const name of SCENARIO_NAMES) {
      const plain = renderPretty(reportOf(name), { color: false });
      expect(ESC.test(plain)).toBe(false);
      expect(plain.includes("\r")).toBe(false);
      const tty = renderPretty(reportOf(name), { color: true });
      expect(CURSOR.test(tty)).toBe(false);
      expect(tty.includes("\r")).toBe(false);
    }
  });

  it("TC-REP-007: every line fits COLUMNS=60; COLUMNS=40 is read as 60; code is cut with …", () => {
    for (const name of SCENARIO_NAMES) {
      for (const width of [60, 40]) {
        const text = renderPretty(reportOf(name), { color: false, width });
        for (const line of text.split("\n")) {
          expect(visible(line), `${name}: ${line}`).toBeLessThanOrEqual(60);
        }
      }
    }
    const fail = renderPretty(reportOf("fail"), { color: false, width: 60 });
    expect(fail).toContain("    survived  src/retry.ts:10:10   Math.…  →  0   return");
    expect(fail).toContain("(removed)");
  });

  it("review m4 / FR-104: wide (CJK) text is measured in terminal columns", () => {
    const wide = (i: number): MutantSpec => ({
      file: `src/日本語のモジュール/変換処理${i}.ts`,
      line: i + 1,
      operator: "boundary",
      original: "<",
      replacement: "<=",
      lineText: [
        `if (値の上限を確認する${i} < 最大値の設定) {`,
        `if (値の上限を確認する${i} <= 最大値の設定) {`,
      ],
      status: "survived",
      tests: [`src/日本語のモジュール/変換処理${i}.test.ts > 境界値のテスト`],
    });
    const text = renderPretty(buildReport(scenario([0, 1, 2].map(wide))).report, {
      color: false,
      width: 60,
    });
    for (const line of text.split("\n")) {
      expect(columns(line), line).toBeLessThanOrEqual(60);
    }
    expect(columns("日本")).toBe(4);
    expect(columns("e\u0301")).toBe(1);
  });

  it("TC-REP-009: the last line is the recap with the verdict and the fraction", () => {
    const last = (text: string) => text.trimEnd().split("\n").at(-1);
    expect(last(renderPretty(reportOf("fail"), { color: false }))).toBe(
      "FAIL 4/13 (30%) · fails below 60%",
    );
    expect(last(renderPretty(reportOf("fail"), { color: false, width: 60 }))).toBe(
      "FAIL 4/13 (30%) · fails below 60%",
    );
    for (const name of SCENARIO_NAMES) {
      const tail = renderPretty(reportOf(name), { color: false }).trimEnd().split("\n").slice(-3);
      expect(tail.join("\n")).toMatch(/PASS|WARN|FAIL|NOT MEASURED/);
    }
  });

  it("TC-REP-001: the baseline line follows scope, and a next step comes before the recap", () => {
    const lines = renderPretty(reportOf("fail"), { color: false }).split("\n");
    expect(lines[2]).toBe("base   tests pass on the unmodified code · canaries 2/2 passed");
    expect(lines).toContain(
      "Next: add assertions that pin the exact behaviour of the lines above.",
    );
    const error = renderPretty(reportOf("red-baseline"), { color: false });
    expect(error).not.toContain("base   tests pass");
    expect(error).toContain("Next: fix the cause above, then run wouldfail again.");
  });

  it("TC-SEC-007 / TC-SEC-012: no ESC from repository text, no line that starts a workflow command", () => {
    const text = renderPretty(reportOf("escape-corpus"), { color: false });
    expect(ESC.test(text)).toBe(false);
    for (const line of text.split("\n")) {
      expect(line).not.toMatch(/^\s*(::|##\[)/);
    }
    const hostile = buildReport(
      scenario([{ ...(RETRY_MUTANTS[0] as MutantSpec), file: "::add-mask::x.ts" }]),
    ).report;
    const out = renderPretty(hostile, { color: false });
    expect(out).toContain("\n  \\u{3A}:add-mask::x.ts\n");
    expect(out).not.toMatch(/^\s*::/m);
  });
});

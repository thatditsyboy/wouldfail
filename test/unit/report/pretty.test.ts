// The pretty reporter (FR-50, FR-123, W-28, BT-7): verdict words, never PASS on an error, every
// cause named, tamper before survivors, unmeasured files listed, SEC-13/14 on untrusted text,
// deterministic and TTY-free (TC-DET-006 ph3 part).
import { describe, expect, it } from "vitest";
import type { MutantStatus } from "../../../src/core/mutant-types.ts";
import type { ScopeFinding } from "../../../src/core/types.ts";
import { buildReport, type ReportInput, renderPretty } from "../../../src/report/index.ts";
import { measured, reportInput, scopeOfFiles, sourceFile } from "../../harness/report.ts";

const many = (status: MutantStatus, n: number): MutantStatus[] => Array(n).fill(status);
const pretty = (input: ReportInput, color = false) =>
  renderPretty(buildReport(input).report, { color });
const lastLine = (text: string) => text.trimEnd().split("\n").at(-1) ?? "";
/** Right-to-left override, built from its code point (never written literally). */
const RLO = String.fromCodePoint(0x202e);
// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for ESC.
const ESC = /\u001b/;

const finding: ScopeFinding = {
  rule: "T08",
  severity: "error",
  file: "src/a.ts",
  path: "src/a.ts",
  line: 0,
  span: "file",
  message: "this change makes src/a.ts binary (a NUL byte)",
};

describe("an error is NOT MEASURED, never PASS (BT-7, TC-SCP-042, TC-SCP-046)", () => {
  const scope = scopeOfFiles([], {
    skipped: [
      { path: "src/a.ts", reason: "binary" },
      { path: "src/f201.ts", reason: "cap" },
    ],
    findings: [finding],
    capExceeded: { sourceFiles: 201, limit: 200 },
    unmeasurable: [{ path: "src/a.ts", code: "WF-E319" }],
  });

  it.each(["gate", "observe"] as const)("%s mode", (mode) => {
    const input = reportInput({ scope });
    const text = pretty({ ...input, settings: { ...input.settings, mode } });
    expect(text).toContain(
      "NOT MEASURED  WF-E319 (repo): the change made src/a.ts unreadable as text",
    );
    expect(text).toContain("also WF-E318 (repo): 201 changed source files exceed the 200-file cap");
    expect(text.match(/^ {2}fix: {2}/gm)).toHaveLength(2);
    expect(text).not.toMatch(/\bPASS\b/);
    expect(text).not.toMatch(/[✓✔]/u);
    expect(text).toContain("src/f201.ts  excluded: cap");
    expect(text).toContain("error  T08  src/a.ts  this change makes src/a.ts binary");
    expect(lastLine(text)).toBe("NOT MEASURED (WF-E319, WF-E318) · cannot measure, exit 3");
  });

  it("an internal WF-E322 is NOT MEASURED too (P2-W8)", () => {
    const text = pretty(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/b.py")]),
        analysisFailures: [
          { path: "src/b.py", message: "too-complex", errorClass: "internal", finding: null },
        ],
      }),
    );
    expect(text).toContain("NOT MEASURED  WF-E322 (internal)");
    expect(text).toContain("doctor --mutants");
    expect(text).not.toMatch(/\bPASS\b/);
  });
});

describe("a measured run", () => {
  const input = measured({
    "src/a.ts": [...many("killed", 4), ...many("survived", 2)],
    "src/b.ts": many("survived", 3),
    "src/c.ts": ["uncovered", "uncovered"],
  });
  const withTamper: ReportInput = {
    ...input,
    tamper: [
      {
        rule: "T04",
        severity: "warn",
        file: "test/a.test.ts",
        line: 40,
        baseLine: null,
        message: 'new test "handles large attempts" has no assertion',
        evidence: "it(...)",
        fix: "assert on the result",
      },
    ],
  };

  it("verdict word, fraction first, explainer sentence, recap last (FR-50, §7.2, W-28)", () => {
    const text = pretty(withTamper);
    expect(text).toContain("FAIL  test strength 4/11 (36%)");
    expect(text).toContain("score fail (below 60%) · tamper warn · file floor warn");
    expect(text).toContain("We made 11 small breaks in the code this PR changed. Tests caught 4.");
    expect(lastLine(text)).toBe("FAIL 4/11 (36%) · fails below 60%");
  });

  it("tamper before survivors; every row has its severity word (FR-123)", () => {
    const text = pretty(withTamper);
    expect(text.indexOf("Tampering (1)")).toBeLessThan(text.indexOf("Not noticed"));
    expect(text).toContain("  warn   T04  test/a.test.ts:40  new test");
    expect(text).toContain("Files below the floor (2)");
    expect(text).toContain("  warn  src/b.ts: 0/3 caught");
    expect(text).toContain("  warn  src/c.ts: 0/2 caught (no covering tests)");
    expect(text).toContain("src/c.ts:1   no test runs this line (1 break)");
    expect(text).toMatch(/src\/a\.ts:5:10 {3}< {2}→ {2}<= {3}boundary {3}ran: test\/a\.test\.ts/);
  });

  it("observe mode says it is not blocking; colour only when enabled; no \\r", () => {
    const observed = pretty({
      ...withTamper,
      settings: { ...withTamper.settings, mode: "observe" },
    });
    expect(lastLine(observed)).toBe(
      "FAIL (observe mode, not blocking) 4/11 (36%) · fails below 60%",
    );
    expect(observed).not.toMatch(ESC);
    expect(observed).not.toContain("\r");
    const coloured = pretty(withTamper, true);
    expect(coloured).toContain("\u001b[31mFAIL\u001b[39m");
  });

  it("TC-DET-006 ph3: the same report renders byte-identically", () => {
    expect(pretty(withTamper)).toBe(pretty(withTamper));
  });

  it("a pass names the threshold it met", () => {
    const text = pretty(measured({ "src/a.ts": many("killed", 6) }));
    expect(text).toContain("PASS  test strength 6/6 (100%)");
    expect(text).toContain("score pass (at or above 80%)");
    expect(lastLine(text)).toBe("PASS 6/6 (100%) · passes at 80%");
    const floored = pretty(
      measured({ "src/a.ts": many("killed", 20), "src/b.ts": many("survived", 3) }),
    );
    expect(lastLine(floored)).toBe("WARN 20/23 (86%) · 1 file(s) below the floor");
  });
});

describe("unmeasured files are always listed (P2-W2, P2-W4, M5, OQ-03)", () => {
  it("not sampled, unmutated, unsampled lines and excluded files", () => {
    const base = measured({ "src/a.ts": ["killed"] });
    const generation = base.generation as NonNullable<ReportInput["generation"]>;
    const text = pretty({
      ...base,
      scope: { ...base.scope, skipped: [{ path: "dist/x.js", reason: "build-output" }] },
      generation: {
        ...generation,
        plan: {
          ...generation.plan,
          notSampled: ["src/n.ts"],
          unsampledLines: new Map([["src/a.ts", [4, 9]]]),
          linesSampled: { mutated: 1, total: 3 },
        },
        files: [
          { path: "src/n.ts", mutants: 0, uncovered: [], reason: "not sampled" },
          {
            path: "src/t.ts",
            mutants: 0,
            uncovered: [{ line: 2, reason: "type-only" }],
            reason: "skipped: type-only",
          },
        ],
      },
    });
    expect(text).toContain("Not checked");
    expect(text).toContain("  sampled 1 of 3 lines");
    expect(text).toContain(
      "src/n.ts  not sampled: the cap was reached before this file got a mutant",
    );
    expect(text).toContain("src/t.ts  no mutants: skipped: type-only");
    expect(text).toContain("src/a.ts  2 changed line(s) not sampled: L4, L9");
    expect(text).toContain("dist/x.js  excluded: build-output");
  });
});

describe("SEC-13 / SEC-14 on untrusted text", () => {
  it("ESC sequences are stripped and bidi controls are shown, not applied", () => {
    const text = pretty(
      reportInput({
        scope: scopeOfFiles([sourceFile("src/a.ts")]),
        errors: [{ code: "WF-E306", message: `test \u001b]52;c;Zm9v\u0007 failed ${RLO}gnp.exe` }],
      }),
      true,
    );
    const body = text
      .replaceAll(`${String.fromCodePoint(0x1b)}[1m`, "")
      .replaceAll(`${String.fromCodePoint(0x1b)}[22m`, "");
    expect(body).not.toMatch(ESC);
    expect(body).toContain("\\u{202E}gnp.exe");
    expect(body).not.toContain(RLO);
  });
});

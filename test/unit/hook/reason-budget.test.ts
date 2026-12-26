// BT-16 for the whole block reason (CI 81c7c5d1, hook-feedback fx-pytest-py): the Stop's notices
// are appended to the agent text, so the agent text is sized with their shortest form kept free,
// and notices that do not fit in full are shortened to their code. Every combination the hook can
// really give together stays within 3,500 bytes, keeps every code, puts blocking lines before
// WF-W advisories, and ends every line as a sentence.
import { describe, expect, it } from "vitest";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { renderHookMessage } from "../../../src/hook/message.ts";
import { noticeLine, noticeReserve, REASON_BYTES, render } from "../../../src/hook/output.ts";
import { AGENT_BYTES, buildReport } from "../../../src/report/index.ts";
import { type MutantSpec, scenario } from "../../harness/scenarios.ts";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const longPath = (i: number) =>
  `pkg${i}/${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(55)}${i}.test.ts`;
const WIDE = "𝒳".repeat(400);

/** The worst measured report the caps allow (as in agent-headroom.test.ts). */
function worst(): ReportV1 {
  const survivors: MutantSpec[] = Array.from({ length: 40 }, (_, i) => ({
    file: longPath(i % 12),
    line: 10_000 + i,
    operator: "boundary",
    original: WIDE,
    replacement: WIDE,
    lineText: [WIDE, WIDE],
    status: i % 3 === 0 ? "uncovered" : "survived",
    fn: "x".repeat(60),
    tests: [`${WIDE} > a`, `${WIDE} > b`],
  }));
  const tamper = Array.from({ length: 12 }, (_, i) => ({
    rule: `T08.${"z".repeat(30)}`,
    severity: "error" as const,
    file: longPath(i),
    line: 99_999,
    baseLine: null,
    message: WIDE,
    evidence: WIDE,
    fix: WIDE,
  }));
  return buildReport(scenario(survivors, { tamper })).report;
}

// Every notice the hook adds to a Stop that measured, at its longest.
const N = {
  W101: "wouldfail: notice WF-W101: `hook.maxRounds` above 3 was clamped to 3",
  W206: `wouldfail: notice WF-W206: the input ${"x".repeat(200)} was ignored: hook mode reads policy from the default branch`,
  W207: "wouldfail: notice WF-W207: the hook base fell back to the local default branch (main): reduced trust",
  W209: `wouldfail: notice WF-W209: the change declares node ${">=99 ".repeat(40)}, which excludes node 22.18.0 that ran the tests`,
  W210: "wouldfail: notice WF-W210: 1,234 selected mutants did not run and 1,234 suspicious kills were not confirmed; counting them as survived would not change the outcome",
  // From state-reset (the real-HOME notice), its own text.
  W212: "wouldfail: notice WF-W212: the tests ran with your real HOME, which is not reset between runs, so a test that keeps state there is not covered; pass --isolate-home to give every run an empty HOME",
  // WF-W206 is kept once per ignored input, so a second long one is a real worst case (WF-W218
  // was withdrawn, coordinator 2026-12-24 20:40).
  W206b: `wouldfail: notice WF-W206: the input ${"z".repeat(200)} was ignored: hook mode reads policy from the default branch`,
  claims: `wouldfail: the agent claims ${Array.from({ length: 20 }, (_, i) => `m${i}`).join(", ")} equivalent; the claim is recorded for the reviewer and changes no score.`,
  switchOff: `wouldfail: notice: a hook entry in ${"y".repeat(150)}/settings.json turns wouldfail off for this repository`,
};
const ALL = Object.values(N);

/** Every subset of the notices, small ones first. */
function subsets(items: readonly string[]): string[][] {
  return Array.from({ length: 2 ** items.length }, (_, mask) =>
    items.filter((_, i) => (mask >> i) & 1),
  );
}

const LINE_OK =
  /[.:)"]$|^#|^`{3,}|^(TAMPER|SURVIVED|UNCOVERED|EXCLUDED|CAUSE|ERROR|FAILING|NOTICE) |^and \d+ more|^Full report: |^$/;

function blockReason(report: ReportV1, notices: readonly string[]): string {
  const reason = renderHookMessage(report, {
    round: { current: 1, max: 1, last: true },
    reportPath: ".git/wouldfail/last-report.json",
    reserveBytes: noticeReserve(notices),
  });
  const out = render("claude", { action: "block", reason, notices });
  return (JSON.parse(out.stdout) as { reason: string }).reason;
}

const codeOf = (line: string) => /^wouldfail: notice (WF-W\d{3})/.exec(line)?.[1] ?? null;

describe("BT-16: the whole block reason, notices included", () => {
  it("the budget is the agent budget", () => {
    expect(REASON_BYTES).toBe(AGENT_BYTES);
  });

  // All 512 combinations, in 16 parts: one test took 7 to 26 s in a full run with coverage and hit
  // the time limit on a busy machine. The parts together are every combination.
  const PARTS = Array.from({ length: 16 }, (_, part) =>
    subsets(ALL).filter((_, i) => i % 16 === part),
  );

  it("the parts hold every combination once", () => {
    expect(new Set(PARTS.flat().map((s) => s.join("\n"))).size).toBe(2 ** ALL.length);
    expect(PARTS.flat()).toHaveLength(2 ** ALL.length);
  });

  it.each(PARTS.map((sets, i) => ({ part: i + 1, sets })))(
    "every combination of notices fits, keeps every code and ends every line as a sentence (part $part of 16)",
    ({ sets }) => {
      const report = worst();
      for (const notices of sets) {
        const reason = blockReason(report, notices);
        const label = `${bytes(reason)} B with ${notices.map((n) => codeOf(n) ?? n.slice(0, 30)).join(", ")}`;
        expect(bytes(reason), label).toBeLessThanOrEqual(REASON_BYTES);
        for (const n of notices) {
          const code = codeOf(n);
          expect(reason, label).toContain(code ?? n.slice(0, 30));
        }
        for (const line of reason.split("\n")) {
          expect(LINE_OK.test(line.trim()), `${label}\n${line}`).toBe(true);
        }
        // Tamper rows are never dropped for notices.
        expect(
          reason.split("\n").filter((l) => l.startsWith("TAMPER ")),
          label,
        ).toHaveLength(5);
      }
    },
  );

  it("blocking lines come before WF-W advisories, and with room the notices stay in full", () => {
    // A typical report leaves room; on the worst one advisories give way to survivor rows.
    const small = buildReport(
      scenario([
        {
          file: "src/a.ts",
          line: 3,
          operator: "boundary",
          original: ">",
          replacement: ">=",
          lineText: ["if (n > 100) {", "if (n >= 100) {"],
          status: "survived",
        },
      ]),
    ).report;
    const reason = blockReason(small, [N.W210, N.claims]);
    const lines = reason.split("\n");
    const claims = lines.findIndex((l) => l.startsWith("wouldfail: the agent claims"));
    const w210 = lines.findIndex((l) => l.startsWith("wouldfail: notice WF-W210"));
    expect(claims).toBeGreaterThan(-1);
    expect(claims).toBeLessThan(w210);
    expect(reason).toContain("counting them as survived would not change the outcome.");
  });

  it("a notice line always ends as a sentence", () => {
    expect(noticeLine("wouldfail: notice WF-W210: two mutants did not run")).toBe(
      "wouldfail: notice WF-W210: two mutants did not run.",
    );
    expect(noticeLine("wouldfail: done.")).toBe("wouldfail: done.");
  });
});

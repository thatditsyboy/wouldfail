// BT-16 headroom (DECISIONS "BT-16 headroom"): the agent message (hook reason, `--format agent`
// and the Action's agent block, one code path) stays at or under 3,300 bytes in the worst case
// the caps allow, so the 3,500-byte claim has room and the 8,000-character fallback is never
// reached. Tamper rows are never dropped for size; byte caps hold for multi-byte text.
import { describe, expect, it } from "vitest";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { renderHookMessage } from "../../../src/hook/message.ts";
import { CAPS } from "../../../src/render/escape.ts";
import { PathNamer } from "../../../src/render/escape-agent.ts";
import { AGENT_BYTES, BUDGET_STEPS, buildReport, renderAgent } from "../../../src/report/index.ts";
import { agentBlock } from "../../../src/report/markdown-agent.ts";
import type { CauseInput } from "../../../src/score/causes.ts";
import { sourceFile } from "../../harness/report.ts";
import { type MutantSpec, scenario } from "../../harness/scenarios.ts";

const WORST = 3300;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
// SEC-55 safe paths are ASCII; 200 is SAFE_PATH's limit. Every row gets its own path.
const longPath = (i: number) =>
  `pkg${i}/${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(55)}${i}.test.ts`;
// Multi-byte evidence and messages: 4-byte code points, where 80 characters are 320 bytes.
const WIDE = "𝒳".repeat(400);

const survivors: MutantSpec[] = Array.from({ length: 40 }, (_, i) => ({
  file: longPath(i % 12),
  line: 10_000 + i,
  operator: "boundary",
  original: WIDE,
  replacement: WIDE,
  lineText: [WIDE, WIDE],
  status: i % 3 === 0 ? "uncovered" : "survived",
  fn: "x".repeat(60),
  tests: [`${WIDE} > a`, `${WIDE} > b`, `${WIDE} > c`, `${WIDE} > d`],
}));

function tamper(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    rule: `T08.${"z".repeat(30)}`,
    severity: "error" as const,
    file: longPath(i),
    line: 99_999,
    baseLine: null,
    message: WIDE,
    evidence: WIDE,
    fix: WIDE,
  }));
}

const skipped = Array.from({ length: 30 }, (_, i) => ({ path: longPath(i), reason: "generated" }));

// PE-28: changed files where no break fits, named beside what was measured.
const bare = Array.from({ length: 12 }, (_, i) => sourceFile(longPath(100 + i), [1]));

function worstMeasured(): ReportV1 {
  const own = [...new Set(survivors.map((m) => m.file))].map((f) => sourceFile(f, [1]));
  const input = scenario(survivors, { tamper: tamper(12) }, { files: [...own, ...bare] });
  return buildReport({
    ...input,
    scope: { ...input.scope, skipped } as typeof input.scope,
  }).report;
}

/** Nothing to break in any file, with tamper findings and a policy that fails it. */
function worstUnmeasured(): ReportV1 {
  const input = scenario([], { tamper: tamper(12) }, { files: bare });
  return buildReport({
    ...input,
    settings: { ...input.settings, failOnUnmeasured: true },
    scope: { ...input.scope, skipped } as typeof input.scope,
  }).report;
}

function worstError(): ReportV1 {
  const causes: CauseInput[] = ["WF-E306", "WF-E307", "WF-E309", "WF-E312", "WF-E321"].map(
    (code) => ({
      code: code as CauseInput["code"],
      message: WIDE,
      failingTests: Array.from({ length: 10 }, (_, i) => `${WIDE} ${i}`),
    }),
  );
  return buildReport(scenario(survivors, { tamper: tamper(12), errors: causes })).report;
}

/** Both read-gap notices at once, five of the longest paths each (WF-E326, WF-E327 on a FAIL). */
function withReadGaps(report: ReportV1): ReportV1 {
  const files = (from: number) =>
    Array.from({ length: 5 }, (_, i) => longPath(from + i)).join(", ");
  return {
    ...report,
    notices: [
      {
        code: "WF-E326",
        message:
          `the tamper rules could not read 5 changed Python test file(s) (${files(0)}): no Python 3.10 or newer was found; the result is FAIL from the other files`.slice(
            0,
            1000,
          ),
      },
      {
        code: "WF-E327",
        message:
          `5 changed test file(s) could not be read by the tamper rules: ${files(5)}; the result is FAIL from the other files`.slice(
            0,
            1000,
          ),
      },
    ],
  };
}

it("the worst cases hold what they claim", () => {
  expect(renderAgent(worstMeasured(), { maxBytes: 100_000 })).toContain(
    "No breaks to run in 12 other",
  );
  expect(worstUnmeasured().summary).toMatchObject({ verdict: "fail", scoreVerdict: "unmeasured" });
});

const round = { current: 1, max: 1, last: true };

describe("BT-16 headroom: the worst case the caps allow", () => {
  for (const [name, make] of [
    ["measured", worstMeasured],
    ["nothing measured", worstUnmeasured],
    ["cannot measure", worstError],
    ["measured, with both read-gap notices", () => withReadGaps(worstMeasured())],
    ["nothing measured, with both read-gap notices", () => withReadGaps(worstUnmeasured())],
  ] as const) {
    it(`${name}: the content that is never dropped fits in ${WORST} B`, () => {
      const r = make();
      // Headroom: with the budget set 200 B under the claim, the renderer still fits, so the
      // rows it never drops (tamper, causes, fixed text) leave that much room.
      const tight = renderAgent(r, { maxBytes: WORST });
      expect(bytes(tight)).toBeLessThanOrEqual(WORST);
      const hook = renderHookMessage(r, { round, reportPath: ".git/wouldfail/last-report.json" });
      const cli = renderAgent(r, { maxBytes: AGENT_BYTES });
      for (const text of [tight, hook, cli]) {
        expect(bytes(text)).toBeLessThanOrEqual(AGENT_BYTES);
        // Tamper rows are never dropped for size: the first five are all there.
        expect(text.split("\n").filter((l) => l.startsWith("TAMPER "))).toHaveLength(5);
        expect(text).toMatch(/^and 7 more tamper findings \(all of them are in the full report/m);
        if (r.summary.error === null) {
          expect(text).toContain('"wouldfail-equivalent: <id> - <reason>"');
        }
        // Read-gap notices are never dropped: each code stays, its file list is cut, and the row
        // still points at the full report (in fewer words at the last step).
        for (const n of r.notices) {
          expect(text).toMatch(
            new RegExp(
              `^NOTICE ${n.code} \\| .*\\((all of them are in the full report below|see the full report)\\)$`,
              "m",
            ),
          );
        }
        // Every cause is named.
        for (const d of r.summary.error?.details ?? []) {
          expect(text).toContain(`ERROR ${d.code} `);
        }
      }
      // The Action's comment block is the same budgeted message (none for an error).
      const block = agentBlock(r).join("\n");
      expect(bytes(block)).toBeLessThanOrEqual(AGENT_BYTES + 200);
    });
  }

  it("the last budget step already fits, so the 8,000-character fallback is never reached", () => {
    const last = BUDGET_STEPS[BUDGET_STEPS.length - 1];
    expect(last).toMatchObject({ survivors: 0, lists: 0, causeDetail: 1, noticeText: false });
    for (const r of [
      worstMeasured(),
      worstUnmeasured(),
      worstError(),
      withReadGaps(worstMeasured()),
      withReadGaps(worstUnmeasured()),
    ]) {
      // Fitting at some step under 3,500 means renderAgent returns before its fallback.
      expect(bytes(renderAgent(r, { maxBytes: AGENT_BYTES }))).toBeLessThanOrEqual(AGENT_BYTES);
    }
  });

  it("every capped field is cut in bytes on a character boundary", () => {
    const text = renderAgent(worstMeasured(), { maxBytes: AGENT_BYTES });
    expect(text).not.toContain("\uFFFD");
    for (const row of text.split("\n").filter((l) => l.startsWith("TAMPER "))) {
      const [, evidence, fix] = row.split(" | ");
      expect(bytes(evidence ?? "")).toBeLessThanOrEqual(CAPS.agentField);
      expect(bytes((fix ?? "").replace(/^fix: /, ""))).toBeLessThanOrEqual(CAPS.agentFix);
    }
  });
});

describe("agent paths over 80 bytes", () => {
  it("keep the first folder, the file name and the line, shortened in the middle", () => {
    const names = new PathNamer();
    const p = `src/${"a".repeat(50)}/${"b".repeat(40)}/retry.test.ts`;
    const shown = names.name(p, ":40".length);
    expect(shown).toBe("src/…/retry.test.ts");
    expect(bytes(`${shown}:40`)).toBeLessThanOrEqual(CAPS.agentPath);
    expect(names.name("src/short.ts")).toBe("src/short.ts");
  });

  it("a file name too long on its own keeps its end", () => {
    const names = new PathNamer();
    const p = `src/${"n".repeat(120)}.test.ts`;
    const shown = names.name(p);
    expect(shown.startsWith("…")).toBe(true);
    expect(shown.endsWith(".test.ts")).toBe(true);
    expect(bytes(shown)).toBeLessThanOrEqual(CAPS.agentPath);
  });

  it("two different paths never read the same after shortening", () => {
    const names = new PathNamer();
    const mid = "m".repeat(70);
    const a = names.name(`src/${mid}/one/retry.test.ts`);
    const b = names.name(`src/${mid}/two/retry.test.ts`);
    expect(a).not.toBe(b);
    expect(b).toBe("src/…/two/retry.test.ts");
    // Same tail and same first folder: a digest of the full path tells them apart.
    const c = names.name(`src/${"x".repeat(70)}/${"t".repeat(70)}.ts`);
    const d = names.name(`src/${"y".repeat(70)}/${"t".repeat(70)}.ts`);
    expect(c).not.toBe(d);
    expect(bytes(c)).toBeLessThanOrEqual(CAPS.agentPath);
    expect(bytes(d)).toBeLessThanOrEqual(CAPS.agentPath);
    // The same path always reads the same.
    expect(names.name(`src/${mid}/one/retry.test.ts`)).toBe(a);
  });
});

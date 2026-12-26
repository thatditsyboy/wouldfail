// DX-4 (PLAN §3.6.31): a deterministic test stub per survivor line, in the runner's idiom, for the
// nearest test file, and the collapsed "Hand this to your agent" block in the PR comment.
import { describe, expect, it } from "vitest";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import { buildReport, renderAgent, renderMarkdown } from "../../../src/report/index.ts";
import { AGENT_SUMMARY, MAX_STUBS } from "../../../src/report/markdown-agent.ts";
import { testStubs } from "../../../src/report/stubs.ts";
import { lineRows } from "../../../src/report/views.ts";
import { parseGfm, walk } from "../../harness/gfm.ts";
import { type MutantSpec, RETRY_MUTANTS, SCENARIOS, scenario } from "../../harness/scenarios.ts";

const report = (name: string) => buildReport((SCENARIOS[name] as () => never)()).report;
const withRunner = (r: ReportV1, runner: "vitest" | "jest" | "cmd"): ReportV1 => ({
  ...r,
  run: {
    ...r.run,
    packages: [{ root: "", runner, runnerVersion: null, selection: "related" }],
  },
  mutants: r.mutants.map((m) => ({ ...m, package: "" })),
});
const stubsOf = (r: ReportV1) => testStubs(r, lineRows(r));

/** Visible lines outside `<details>`, as the BT-17 test counts them. */
function visibleLines(text: string): number {
  let depth = 0;
  let count = 0;
  for (const line of text.trimEnd().split("\n")) {
    if (line.startsWith("<details>")) {
      depth += 1;
      count += depth === 1 ? 1 : 0;
    } else if (line === "</details>") {
      depth -= 1;
      count += depth === 0 ? 1 : 0;
    } else if (depth === 0) {
      count += 1;
    }
  }
  return count;
}

describe("DX-4 test stubs", () => {
  it("vitest and jest get it(...), the cmd runner node:test's test(...)", () => {
    const fail = report("fail");
    for (const [runner, call, idiom] of [
      ["vitest", "it(", "vitest"],
      ["jest", "it(", "jest"],
      ["cmd", "test(", "node-test"],
    ] as const) {
      const stubs = stubsOf(withRunner(fail, runner));
      expect(stubs.length).toBe(lineRows(fail).length);
      for (const stub of stubs) {
        expect(stub.idiom).toBe(idiom);
        expect(stub.language).toBe("ts");
        expect(stub.lines.find((l) => !l.startsWith("//"))?.startsWith(call)).toBe(true);
        expect(stub.lines).toContain('  throw new Error("wouldfail stub: write this test");');
      }
    }
  });

  it("the file is the test that ran the line, else the sibling test file", () => {
    const fail = report("fail");
    const rows = lineRows(fail);
    const stubs = testStubs(fail, rows);
    rows.forEach((row, i) => {
      const ran = row.status === "survived" ? row.top.tests[0] : undefined;
      expect(stubs[i]?.file).toBe(ran === undefined ? "src/retry.test.ts" : ran.split(" > ")[0]);
    });
  });

  it("Python survivors get a pytest function that fails until it is written", () => {
    const py: MutantSpec = {
      file: "pkg/retry.py",
      line: 3,
      operator: "boundary",
      original: "<",
      replacement: "<=",
      lineText: ["    if attempt < max_attempts:", "    if attempt <= max_attempts:"],
      status: "uncovered",
    };
    const r = buildReport(scenario([py])).report;
    const [stub] = stubsOf(r);
    expect(stub?.file).toBe("pkg/test_retry.py");
    expect(stub?.idiom).toBe("pytest");
    expect(stub?.lines[0]).toMatch(/^def test_[a-z0-9_]+\(\):$/);
    expect(stub?.lines.at(-1)).toBe(
      '    raise NotImplementedError("wouldfail stub: write this test")',
    );
  });

  it("repository text is a JSON string or a one-line comment, never code", () => {
    const hostile: MutantSpec = {
      ...(RETRY_MUTANTS[0] as MutantSpec),
      lineText: ['if (a") { evil(); //\n< b) {', 'if (a") { evil(); //\n<= b) {'],
      status: "uncovered",
    };
    const r = buildReport(scenario([hostile])).report;
    for (const stub of stubsOf(r)) {
      const [, head, note] = stub.lines;
      expect(head).toMatch(/^it\("(?:[^"\\]|\\.)*", \(\) => \{$/);
      expect(note?.startsWith("  // wouldfail: ")).toBe(true);
      expect(stub.lines.every((l) => !l.includes("\n"))).toBe(true);
    }
  });

  it("review dx-m1: a line separator in the path cannot end the comment", () => {
    const spec: MutantSpec = {
      ...(RETRY_MUTANTS[0] as MutantSpec),
      file: `src/a${String.fromCodePoint(0x2028)}evil();${String.fromCodePoint(0x2029)}b.ts`,
      status: "uncovered",
    };
    const r = buildReport(scenario([spec])).report;
    for (const stub of stubsOf(r)) {
      const text = stub.lines.join("\n");
      expect(text).not.toMatch(/[\u2028\u2029\r\u0085]/u);
      expect(stub.lines.find((l) => l.includes("wouldfail:"))).toContain("\\u{2028}evil();");
    }
  });

  it("review dx-m2: Python stub names are unique within a test file", () => {
    const line = (n: number): MutantSpec => ({
      file: "pkg/retry.py",
      line: n,
      operator: "boolean",
      original: "True",
      replacement: "False",
      lineText: ["    return True", "    return False"],
      status: "uncovered",
    });
    const r = buildReport(scenario([line(3), line(7), line(9)])).report;
    const names = stubsOf(r).map((s) => s.lines[0]);
    expect(new Set(names).size).toBe(names.length);
    expect(names[1]).toMatch(/_line_7\(\):$/);
  });

  it("review dx-m3: each JS idiom says what to import, once per file", () => {
    const fail = report("fail");
    const first = (runner: "vitest" | "jest" | "cmd") => stubsOf(withRunner(fail, runner))[0];
    expect(first("vitest")?.lines[0]).toBe(
      '// Once at the top of the file, if it is not there yet: import { expect, it } from "vitest";',
    );
    expect(first("cmd")?.lines[0]).toContain('import { test } from "node:test";');
    expect(first("cmd")?.lines[0]).toContain('import assert from "node:assert/strict";');
    expect(first("jest")?.lines[0]?.startsWith("it(")).toBe(true);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(stubsOf(report("many-survivors")))).toBe(
      JSON.stringify(stubsOf(report("many-survivors"))),
    );
  });
});

describe("DX-4 in the PR comment", () => {
  it("a failing run hands the agent message over, collapsed, in one fence", () => {
    const fail = report("fail");
    const text = renderMarkdown(fail);
    const at = text.indexOf(AGENT_SUMMARY);
    expect(at).toBeGreaterThan(0);
    const block = text.slice(at);
    expect(block).toContain(renderAgent(fail).split("\n")[0]);
    // GFM sees the whole agent message as one code block inside the details.
    const codes: string[] = [];
    walk(parseGfm(block), (node) => {
      if (node.type === "code") {
        codes.push(node.value);
      }
    });
    expect(codes).toHaveLength(1);
    expect(codes[0]).toBe(renderAgent(fail).trimEnd());
    expect(visibleLines(text)).toBeLessThanOrEqual(40);
  });

  it("no block on a pass or a run that could not measure (SEC-18), none when turned off", () => {
    for (const name of ["pass", "red-baseline", "scope-error", "empty"]) {
      expect(renderMarkdown(report(name)), name).not.toContain(AGENT_SUMMARY);
    }
    expect(renderMarkdown(report("fail"), { agentPrompt: false })).not.toContain(AGENT_SUMMARY);
  });

  it("the stubs sit in the More details, at most MAX_STUBS, the rest counted", () => {
    const many = report("many-survivors");
    const text = renderMarkdown(many);
    const more = text.slice(text.indexOf("<details><summary>More:"), text.indexOf(AGENT_SUMMARY));
    const stubs = (more.match(/^Test stub for /gm) ?? []).length;
    expect(stubs).toBe(Math.min(MAX_STUBS, lineRows(many).length));
    if (lineRows(many).length > MAX_STUBS) {
      expect(more).toContain(`${lineRows(many).length - MAX_STUBS} more lines without a stub here`);
    }
    expect(visibleLines(text)).toBeLessThanOrEqual(40);
  });
});

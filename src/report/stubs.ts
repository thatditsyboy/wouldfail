/**
 * Test stubs (DX-4, PLAN §3.6.31): for each survivor line, a deterministic starting point in the
 * runner's idiom, in the test file nearest to the change: the file of the first test that ran the
 * line, else the conventional sibling (`siblingTest`). No LLM (D11): the same report always gives
 * the same stubs. A stub is a skeleton, never a claim about the right assertion: it fails until the
 * person or agent writing the test replaces the body, so a pasted stub can never pass hollow.
 *
 * Repository text reaches a stub only as a JSON string literal (the test name) or inside a line
 * comment, and every line is sanitised again by the fence that shows it (SEC-10).
 */
import type { ReportMutant, ReportV1, RunnerId } from "../core/report-types.ts";
import { CAPS, cap, sanitize } from "../render/escape.ts";
import { testFileOf, withoutCodeMarks } from "../render/escape-agent.ts";
import { probe, siblingTest, uncoveredProbe } from "./probes.ts";
import type { LineRow } from "./views.ts";

export type StubIdiom = "vitest" | "jest" | "node-test" | "pytest";

export interface TestStub {
  /** The test file the stub belongs in (repo-relative). */
  readonly file: string;
  readonly idiom: StubIdiom;
  readonly language: "ts" | "py";
  readonly lines: readonly string[];
}

const NAME_MAX = 100;

/**
 * Review dx-m3: what a stub needs imported to load. vitest's default is `globals: false` (an
 * explicit import works with globals on too); `node:test` always needs its import; jest's globals
 * are on by default.
 */
const IMPORTS: Readonly<Record<StubIdiom, string | null>> = {
  vitest: 'import { expect, it } from "vitest";',
  jest: null,
  "node-test": 'import assert from "node:assert/strict"; import { test } from "node:test";',
  pytest: null,
};

/** The runner idiom for a mutant: its package's runner, else by language. */
export function idiomOf(report: ReportV1, m: ReportMutant): StubIdiom {
  if (m.file.endsWith(".py")) {
    return "pytest";
  }
  const runner: RunnerId | undefined = report.run.packages.find(
    (p) => p.root === m.package,
  )?.runner;
  return runner === "jest" ? "jest" : runner === "cmd" ? "node-test" : "vitest";
}

/** The probe sentence as plain words: no backticks, one line, capped. */
function testName(row: LineRow): string {
  const sentence = row.status === "uncovered" ? uncoveredProbe(row.top) : probe(row.top);
  return cap(sanitize(withoutCodeMarks(sentence), "json"), NAME_MAX);
}

/** A Python test function name from the sentence: `test_` and lower-case words. */
function pythonName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60)
    .replace(/_+$/, "");
  return `test_${slug === "" ? "case" : slug}`;
}

/** One comment line naming the break, safe in any language's line comment. */
function breakNote(m: ReportMutant): string {
  const before = cap(sanitize(m.lineText.original.trim() || m.original, "json"), CAPS.line);
  const after =
    m.operator === "delete"
      ? "(statement removed)"
      : cap(sanitize(m.lineText.mutated.trim() || m.replacement, "json"), CAPS.line);
  // Review dx-m1: the path too, so a line separator in it cannot end the comment.
  const file = cap(sanitize(m.file, "json"), CAPS.path);
  return `${file}:${m.line}: ${before}  ->  ${after}`;
}

function jsStub(idiom: StubIdiom, name: string, m: ReportMutant, row: LineRow): string[] {
  const call = idiom === "node-test" ? "test" : "it";
  const imports = IMPORTS[idiom];
  const shape =
    idiom === "node-test"
      ? "  // assert.deepEqual(actual, expected);"
      : "  // expect(actual).toEqual(expected);";
  return [
    ...(imports === null
      ? []
      : [`// Once at the top of the file, if it is not there yet: ${imports}`]),
    `${call}(${JSON.stringify(name)}, () => {`,
    `  // wouldfail: ${row.status === "uncovered" ? "no test runs" : "no test noticed"} ${breakNote(m)}`,
    "  // Call the code so that this break changes the result, then assert the exact value:",
    shape,
    '  throw new Error("wouldfail stub: write this test");',
    "});",
  ];
}

function pyStub(fn: string, name: string, m: ReportMutant, row: LineRow): string[] {
  return [
    `def ${fn}():`,
    `    # wouldfail: ${row.status === "uncovered" ? "no test runs" : "no test noticed"} ${breakNote(m)}`,
    `    # ${name}`,
    "    # Call the code so that this break changes the result, then assert the exact value:",
    "    # assert actual == expected",
    '    raise NotImplementedError("wouldfail stub: write this test")',
  ];
}

/** Stubs for the given survivor rows, in row order. */
export function testStubs(report: ReportV1, rows: readonly LineRow[]): TestStub[] {
  // Review dx-m2: Python resolves a repeated function name to the last one, so names are unique
  // per test file; a repeat gets the line number, then a counter.
  const taken = new Map<string, Set<string>>();
  const unique = (file: string, base: string, line: number): string => {
    const names = taken.get(file) ?? new Set<string>();
    taken.set(file, names);
    let name = names.has(base) ? `${base}_line_${line}` : base;
    for (let n = 2; names.has(name); n += 1) {
      name = `${base}_line_${line}_${n}`;
    }
    names.add(name);
    return name;
  };
  return rows.map((row) => {
    const m = row.top;
    const idiom = idiomOf(report, m);
    const ran = row.status === "survived" ? m.tests[0] : undefined;
    const file = ran === undefined ? siblingTest(m.file) : testFileOf(ran);
    const name = testName(row);
    if (idiom === "pytest") {
      const fn = unique(file, pythonName(name), m.line);
      return { file, idiom, language: "py", lines: pyStub(fn, name, m, row) };
    }
    return { file, idiom, language: "ts", lines: jsStub(idiom, name, m, row) };
  });
}

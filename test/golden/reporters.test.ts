// Reporter goldens (Q7, TC-REP-049, TC-REP-050, TC-DET-006): every reporter × every scenario ×
// the escape corpus, compared byte for byte. Goldens change only with UPDATE_GOLDEN=1 and a
// reviewed diff. The lint rows run over the committed files: FR-121 headings (TC-REP-052), verdict
// words and emoji next to text (TC-REP-005), and every JSON golden valid (TC-DOCS-008).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  buildReport,
  renderAgent,
  renderJson,
  renderMarkdown,
  renderPretty,
} from "../../src/report/index.ts";
import { checkReport } from "../harness/report.ts";
import { SCENARIO_NAMES, SCENARIOS } from "../harness/scenarios.ts";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "reporters");
const LINKS = { server: "https://github.com", repo: "octo/retry", sha: "d".repeat(40) };
const UPDATE = process.env["UPDATE_GOLDEN"] === "1";

/** Format name → file name and renderer. */
const FORMATS: Readonly<Record<string, { file: string; render: (r: ReportV1) => string }>> = {
  pretty: { file: "pretty.txt", render: (r) => renderPretty(r, { color: false }) },
  "pretty-tty": {
    file: "pretty-tty.txt",
    render: (r) => renderPretty(r, { color: true, width: 80 }),
  },
  "pretty-60": {
    file: "pretty-60.txt",
    render: (r) => renderPretty(r, { color: false, width: 60 }),
  },
  // Not `.json`: the golden is the exact stdout bytes, which Biome would reformat.
  json: { file: "json.txt", render: renderJson },
  markdown: { file: "markdown.md", render: (r) => renderMarkdown(r) },
  "markdown-action": {
    file: "markdown-action.md",
    render: (r) => renderMarkdown(r, { links: LINKS }),
  },
  agent: { file: "agent.md", render: (r) => renderAgent(r) },
  "agent-minimal": { file: "agent-minimal.md", render: (r) => renderAgent(r, { minimal: true }) },
};

const reportOf = (name: string) => buildReport((SCENARIOS[name] as () => never)()).report;

function golden(name: string, file: string, actual: string): void {
  const path = join(DIR, name, file);
  if (UPDATE) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, actual);
    return;
  }
  expect(existsSync(path), `${path} is missing; run UPDATE_GOLDEN=1 and review the diff`).toBe(
    true,
  );
  expect(actual).toBe(readFileSync(path, "utf8"));
}

describe.each(SCENARIO_NAMES)("golden: %s", (name) => {
  it.each(Object.keys(FORMATS))("%s", (format) => {
    const { file, render } = FORMATS[format] as (typeof FORMATS)[string];
    const report = reportOf(name);
    const first = render(report);
    expect(render(reportOf(name))).toBe(first);
    golden(name, file, first);
  });
});

describe("golden meta (TC-REP-049)", () => {
  it("every scenario has every format, and no golden is orphaned", () => {
    const expected = new Set(
      SCENARIO_NAMES.flatMap((n) => Object.values(FORMATS).map((f) => `${n}/${f.file}`)),
    );
    const actual = readdirSync(DIR).flatMap((n) =>
      readdirSync(join(DIR, n)).map((f) => `${n}/${f}`),
    );
    expect(new Set(actual)).toEqual(expected);
    expect(SCENARIO_NAMES).toContain("escape-corpus");
  });
});

const read = (name: string, format: string) =>
  readFileSync(join(DIR, name, (FORMATS[format] as { file: string }).file), "utf8");
const EMOJI = /\p{Extended_Pictographic}/u;

describe("golden lint", () => {
  it("TC-REP-052: every markdown heading starts with the verdict word", () => {
    for (const name of SCENARIO_NAMES) {
      for (const format of ["markdown", "markdown-action"]) {
        const heading = (read(name, format).split("\n")[1] ?? "").replace(/^### /, "");
        expect(heading).toMatch(/^wouldfail: (PASS|WARN|FAIL|NOT MEASURED|nothing to check) /);
        const firstEmoji = heading.search(EMOJI);
        expect(firstEmoji).toBeGreaterThan(heading.indexOf(":") + 2);
      }
    }
  });

  it("TC-REP-005: the verdict is a word in pretty and markdown, and every emoji sits next to text", () => {
    for (const name of SCENARIO_NAMES) {
      for (const format of ["pretty", "pretty-tty", "pretty-60", "markdown", "markdown-action"]) {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: strips the colour codes.
        const text = read(name, format).replace(/\u001b\[[0-9;]*m/g, "");
        expect(text).toMatch(/\b(PASS|WARN|FAIL|NOT MEASURED|nothing to check)\b/);
        for (const line of text.split("\n")) {
          for (const match of line.matchAll(/\p{Extended_Pictographic}/gu)) {
            const i = match.index ?? 0;
            const around = `${line.slice(Math.max(0, i - 2), i)}${line.slice(i + match[0].length, i + match[0].length + 2)}`;
            expect(around.trim().length, `${name}/${format}: ${line}`).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  it("TC-REP-054: every tamper and survivor row in pretty names its severity or status", () => {
    for (const name of SCENARIO_NAMES) {
      const lines = read(name, "pretty").split("\n");
      const start = lines.findIndex((l) => l.startsWith("Tampering ("));
      if (start !== -1) {
        for (const row of lines.slice(start + 1).filter((l) => /^ {2}\S/.test(l))) {
          if (row === "" || !/^ {2}(error|warn) /.test(row)) {
            break;
          }
          expect(row).toMatch(/^ {2}(error|warn) /);
        }
      }
      for (const row of lines.filter((l) => /\.ts:\d+:\d+ /.test(l) && l.startsWith("    "))) {
        expect(row).toMatch(/^ {4}survived {2}/);
      }
      for (const row of lines.filter((l) => l.includes("no test runs this line"))) {
        expect(row).toMatch(/^ {2}uncovered {2}/);
      }
    }
  });

  it("TC-DOCS-008: every JSON golden validates against schema/report.v1.json", () => {
    for (const name of SCENARIO_NAMES) {
      const parsed = JSON.parse(read(name, "json")) as ReportV1;
      expect(checkReport(parsed)).toEqual([]);
    }
  });
});

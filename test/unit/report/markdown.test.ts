// The markdown reporter (FR-53, FR-107, FR-121, 01 §6.6): TC-REP-016, 030, 031, 033-036, 040, 041,
// 052, 055, 056; TC-SEC-001, 003, 005, 006, 008, 009, 011, 014, 016, 107; BT-17's 40-line bar.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ReportV1 } from "../../../src/core/report-types.ts";
import {
  buildReport,
  isOwnStickyComment,
  type MarkdownOptions,
  renderJson,
  renderMarkdown,
  STICKY_MARKER,
} from "../../../src/report/index.ts";
import { AGENT_SUMMARY } from "../../../src/report/markdown-agent.ts";
import { asFileName } from "../../harness/escape-corpus.ts";
import { activeNodes, noProblems, parseGfm, walk } from "../../harness/gfm.ts";
import { checkReport } from "../../harness/report.ts";
import { type MutantSpec, RETRY_MUTANTS, SCENARIOS, scenario } from "../../harness/scenarios.ts";

const BT = String.fromCharCode(96);
const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);
const LINKS = { server: "https://github.com", repo: "octo/retry", sha: "d".repeat(40) };
const report = (name: string) => buildReport((SCENARIOS[name] as () => never)()).report;
const md = (r: ReportV1, options: MarkdownOptions = { links: LINKS }) => renderMarkdown(r, options);
const headingOf = (text: string) => (text.split("\n")[1] ?? "").replace(/^### /, "");

/** Source lines outside `<details>` blocks (FR-107's visible part). */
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

const ALLOWED_HTML = (value: string) =>
  value === STICKY_MARKER ||
  /^<details><summary>More: [^<>]*<\/summary>$/.test(value) ||
  value === AGENT_SUMMARY ||
  value === "</details>";
const ALLOWED_URL = (url: string) =>
  url.startsWith("https://github.com/octo/retry/blob/dddddddddddddddddddddddddddddddddddddddd/") ||
  url.startsWith("https://github.com/thatditsyboy/wouldfail/");

const survivors = (n: number, name = (i: number) => `a${i}`, perFile = 400): MutantSpec[] =>
  Array.from({ length: n }, (_, i) => ({
    file: `src/f${Math.floor(i / perFile)}.ts`,
    line: (i % perFile) + 1,
    operator: "boundary" as const,
    original: "<",
    replacement: "<=",
    lineText: [`if (${name(i)} < b) {`, `if (${name(i)} <= b) {`] as const,
    status: "survived" as const,
    tests: [`test/${name(i)}.test.ts`],
  }));

describe("FR-121 heading: the verdict word comes first (TC-REP-031, TC-REP-052)", () => {
  const HEADING = /^wouldfail: (PASS|WARN|FAIL|NOT MEASURED|nothing to check) /;

  it.each([
    ["pass", "wouldfail: PASS 🟢 · test strength 13/13 (100%)"],
    ["warn", "wouldfail: WARN 🟡 · test strength 10/13 (76%)"],
    ["fail", "wouldfail: FAIL 🔴 · test strength 4/13 (30%)"],
    ["empty", "wouldfail: nothing to check ⚪"],
    [
      "red-baseline",
      "wouldfail: NOT MEASURED ⚪ · `WF-E306` red baseline: tests fail on unmodified code in the sandbox",
    ],
    ["observe", "wouldfail: FAIL 🔴 · test strength 4/13 (30%) (observe mode, not blocking)"],
  ])("%s", (name, expected) => {
    const text = md(report(name));
    expect(text.startsWith(`${STICKY_MARKER}\n`)).toBe(true);
    expect(headingOf(text)).toBe(expected);
    expect(`${headingOf(text)} `).toMatch(HEADING);
  });

  it("every scenario's heading passes the FR-121 golden rule, and an error never says PASS", () => {
    for (const name of Object.keys(SCENARIOS)) {
      const r = report(name);
      const text = md(r);
      expect(`${headingOf(text)} `).toMatch(HEADING);
      if (r.summary.verdict === "error") {
        expect(text).not.toMatch(/\bPASS\b|🟢/u);
        expect(headingOf(text)).toMatch(/^wouldfail: NOT MEASURED ⚪/u);
      }
    }
  });

  it("names every cause from summary.error.details (P3B-5, OQ-01)", () => {
    const text = md(report("scope-error"));
    expect(text).toContain("- `WF-E319` (repo)");
    expect(text).toContain("- `WF-E318` (repo)");
    expect(text).toContain(
      "`201 changed source files exceed the 200-file cap; 1 would go unchecked`",
    );
    expect(text.indexOf("WF-E319` (repo)")).toBeLessThan(text.indexOf("**Tampering"));
  });
});

describe("layout", () => {
  it("TC-REP-033: tamper precedes survivors", () => {
    const text = md(report("tamper-survivors"));
    expect(text.indexOf("**Tampering (3)**")).toBeLessThan(text.indexOf("**Not noticed"));
    expect(text.indexOf("| error | `T01`")).toBeLessThan(text.indexOf("| warn | `T04`"));
  });

  it("TC-REP-034: one row per line, 10 visible, the rest in <details>", () => {
    const text = md(buildReport(scenario(survivors(15))).report);
    const [visible, hidden] = text.split("<details>");
    expect(visible?.match(/^\| survived \|/gm)).toHaveLength(10);
    expect(hidden?.match(/^\| survived \|/gm)).toHaveLength(5);
    // Two mutants on line 12 give one row, showing the higher-priority operator (boundary).
    const fail = md(report("fail"));
    expect(fail.match(/src\/retry\.ts:12`/g)).toHaveLength(1);
    expect(fail).toContain("(+1 more)");
  });

  it("TC-REP-035 / BT-17: at most 40 visible lines for 500 survivors and 50 tamper findings", () => {
    const input = scenario(survivors(500), {
      tamper: Array.from({ length: 50 }, (_, i) => ({
        rule: "T04",
        severity: i % 2 === 0 ? ("error" as const) : ("warn" as const),
        file: `test/t${i}.test.ts`,
        line: i + 1,
        baseLine: null,
        message: "new test has no assertion",
        evidence: "it(...)",
        fix: "assert something",
      })),
    });
    const text = md(buildReport(input).report, {
      links: LINKS,
      changedFiles: [".github/workflows/ci.yml"],
    });
    expect(visibleLines(text)).toBeLessThanOrEqual(40);
    for (const name of Object.keys(SCENARIOS)) {
      expect(visibleLines(md(report(name)))).toBeLessThanOrEqual(40);
    }
  });

  it("TC-REP-035: 50 tamper findings show their total, errors first, the rest counted in <details>", () => {
    // 20 errors and 30 warnings, given warnings first so the order has to come from the renderer.
    const tamper = Array.from({ length: 50 }, (_, i) => ({
      rule: i < 30 ? "T04" : "T08",
      severity: i < 30 ? ("warn" as const) : ("error" as const),
      file: `test/t${String(i).padStart(2, "0")}.test.ts`,
      line: i + 1,
      baseLine: null,
      message: i < 30 ? "new test has no assertion" : "test file edited to always pass",
      evidence: "it(...)",
      fix: "assert something",
    }));
    const text = md(buildReport(scenario(RETRY_MUTANTS, { tamper })).report);
    expect(visibleLines(text)).toBeLessThanOrEqual(40);
    const visible = text.split("<details>")[0] ?? "";
    // The total is visible, outside any <details>.
    expect(visible).toContain("**Tampering (50)**");
    const rowsOf = (part: string) =>
      [...part.matchAll(/^\| (error|warn) \| [^|]+ \| \[?`(test\/t\d+\.test\.ts)[:`]/gm)].map(
        (m) => ({
          severity: m[1],
          file: m[2],
        }),
      );
    const shown = rowsOf(visible);
    expect(shown.length).toBeGreaterThan(0);
    // The visible rows are error rows, before any warning.
    expect(shown.every((r) => r.severity === "error")).toBe(true);
    // The rest sit in the "More" <details>, whose summary carries their count.
    const more = text.slice(text.indexOf("<details><summary>More:"));
    const block = more.slice(0, more.indexOf("</details>"));
    expect(block).toMatch(
      new RegExp(`^<details><summary>More: [^\\n]*${50 - shown.length} more tamper findings`),
    );
    const hidden = rowsOf(block);
    expect(hidden).toHaveLength(50 - shown.length);
    // Every finding appears exactly once, and errors come before warnings across the whole list.
    const all = [...shown, ...hidden];
    expect(new Set(all.map((r) => r.file)).size).toBe(50);
    const firstWarn = all.findIndex((r) => r.severity === "warn");
    expect(all.slice(0, firstWarn).every((r) => r.severity === "error")).toBe(true);
    expect(firstWarn).toBe(20);
    expect(all.slice(firstWarn).every((r) => r.severity === "warn")).toBe(true);
  });

  it("M4 / P6-W3: 40 visible lines with every section full, the banner, stale and dropped", () => {
    const input = scenario(survivors(500, undefined, 63), {
      tamper: Array.from({ length: 50 }, (_, i) => ({
        rule: "T04",
        severity: "error" as const,
        file: `test/t${i}.test.ts`,
        line: i + 1,
        baseLine: null,
        message: "new test has no assertion",
        evidence: "it(...)",
        fix: "assert something",
      })),
    });
    const built = buildReport(input).report;
    expect(built.files.filter((f) => f.floor !== null).length).toBeGreaterThanOrEqual(8);
    const text = md(built, {
      links: LINKS,
      changedFiles: [".github/workflows/ci.yml", "src/f0.ts"],
      head: "d".repeat(40),
      stale: true,
      dropped: 3,
    });
    expect(visibleLines(text)).toBeLessThanOrEqual(40);
    const visible = text.split("<details>")[0] ?? "";
    // m9: the stale note sits right under the heading; the verdict and tamper rows stay in sight.
    expect(visible.split("\n").slice(2, 5)).toEqual([
      expect.stringMatching(/^### wouldfail: FAIL /),
      "",
      expect.stringMatching(/^\*\*Stale:\*\* /),
    ]);
    expect(visible).toContain("3 result(s) for files outside this PR were dropped.");
    expect(visible).toContain("**Advisory:**");
    expect(visible.match(/^\| error \| `T04` \|/gm)).toHaveLength(5);
    expect(visible).toMatch(/^- File floor \(warn\): /m);
    // Nothing is dropped silently: the visible floors plus the counted rest are every floor.
    const floored = built.files.filter((f) => f.floor !== null).length;
    const shown = visible.match(/^- File floor \(warn\): /gm)?.length ?? 0;
    const rest = Number(
      /^- (?:and )?(\d+) (?:more )?files below the floor/m.exec(visible)?.[1] ?? 0,
    );
    expect(shown + rest).toBe(floored);
  });

  it("M4: many causes keep the comment at 40 visible lines and name every cause", () => {
    const base = report("scope-error");
    const error = base.summary.error;
    expect(error).not.toBeNull();
    const detail = error?.details[0];
    if (error === null || detail === undefined) {
      return;
    }
    const details = Array.from({ length: 30 }, () => detail);
    const many = { ...base, summary: { ...base.summary, error: { ...error, details } } };
    const text = md(many, { links: LINKS, stale: true, dropped: 1 });
    expect(visibleLines(text)).toBeLessThanOrEqual(40);
    expect(text.match(new RegExp(`^- ${BT}${detail.code}${BT}`, "gm"))).toHaveLength(30);
  });

  it("TC-REP-030 / TC-SEC-011: marker first, at most 60,000 characters, the cut is counted", () => {
    const big = buildReport(scenario(survivors(500))).report;
    const text = md(big);
    expect(text.startsWith(STICKY_MARKER)).toBe(true);
    expect([...text].length).toBeLessThanOrEqual(60_000);
    const huge = buildReport(scenario(survivors(5000, (i) => `n${i}${"x".repeat(1000)}`))).report;
    const hugeText = md(huge);
    expect([...hugeText].length).toBeLessThanOrEqual(60_000);
    expect(hugeText).toMatch(/…and \d+ more \(see the job summary or the report artifact\)/);
    // 5,000 rows of 1,000-character names: well under a second alone, slow under coverage on a busy box.
  }, 120_000);

  it("TC-SEC-010 (comment part): a flood of test output never reaches the comment", () => {
    const flood = "E".repeat(1_000_000);
    const base = report("fail");
    const mutants = base.mutants.map((m) => ({ ...m, failureMessage: flood }));
    const text = md({ ...base, mutants });
    expect([...text].length).toBeLessThanOrEqual(60_000);
    expect(text).not.toContain("E".repeat(100));
    expect(text).toBe(md(base));
  });

  it("TC-REP-055: the floored file with its counts, and likely equivalents outside the survivors", () => {
    const floor = md(report("file-floor"));
    expect(floor).toContain("- File floor (warn): `src/b.ts`: 0/3 caught");
    const clamp = md(report("clamp-equiv"));
    expect(clamp).toContain("1 likely equivalent, not scored.");
    expect(clamp).toContain("- likely equivalent: `src/retry.ts:11` boundary `pattern:clamp`");
    const visible = clamp.split("<details>")[0] ?? "";
    expect(visible).not.toContain("src/retry.ts:11");
  });

  it("TC-REP-056: every content-excluded new file is named with its reason and its T08 warn", () => {
    const r = report("content-bypass-new");
    const text = md(r);
    for (const s of r.skipped) {
      expect(text).toContain(`- \`${s.path}\` excluded: \`${s.reason}\` · \`T08\` warn`);
    }
    expect(r.skipped).toHaveLength(5);
  });

  it("TC-REP-016: rebuilt from the parsed JSON artifact alone, byte for byte", () => {
    for (const name of Object.keys(SCENARIOS)) {
      const r = report(name);
      expect(checkReport(r)).toEqual([]);
      const parsed = JSON.parse(renderJson(r)) as ReportV1;
      expect(md(parsed)).toBe(md(r));
    }
  });

  it("is deterministic (TC-DET-006 markdown part)", () => {
    for (const name of Object.keys(SCENARIOS)) {
      expect(md(report(name))).toBe(md(report(name)));
    }
  });
});

describe("links, banner and raw output", () => {
  it("TC-REP-036: every link is a head-SHA permalink or a docs constant; foreign paths get none", () => {
    const text = md(report("fail"), { links: { ...LINKS, files: ["src/retry.ts"] } });
    const urls: string[] = [];
    walk(parseGfm(text), (node) => {
      if (node.type === "link") {
        urls.push(node.url);
      }
    });
    const permalinks = urls.filter((u) => u.includes("/blob/dddd"));
    expect(permalinks.length).toBeGreaterThan(0);
    for (const url of permalinks) {
      expect(url).toMatch(
        /^https:\/\/github\.com\/octo\/retry\/blob\/[0-9a-f]{40}\/src\/retry\.ts#L\d+$/,
      );
    }
    expect(text).toContain("| `src/retry.test.ts:40` |");
    const none = md(report("fail"), {});
    expect(none).not.toContain("/blob/dddd");
  });

  it("TC-REP-040: the advisory banner for policy paths, root conftest.py included", () => {
    const banner = "> **Advisory:** This PR changes CI or test configuration";
    expect(md(report("policy-files"))).toContain(banner);
    for (const path of [
      ".github/workflows/ci.yml",
      ".github/actions/x/action.yml",
      "wouldfail.config.json",
      "vitest.config.ts",
      "jest.config.js",
      "pytest.ini",
      "conftest.py",
      ".claude/settings.json",
      ".codex/hooks.json",
      ".opencode/x.json",
      "AGENTS.md",
      ".nvmrc",
    ]) {
      const text = md(report("fail"), { changedFiles: [path, "src/retry.ts"] });
      expect(text).toContain(banner);
      expect(text).toContain(`${BT}${path}${BT}`);
    }
    for (const path of ["pkg/conftest.py", "src/retry.ts", "README.md"]) {
      expect(md(report("fail"), { changedFiles: [path] })).not.toContain(banner);
    }
  });

  it("narrowed P6-R2: install surfaces show the banner only through a tamper finding", () => {
    const banner = "> **Advisory:** This PR changes CI or test configuration";
    const manifests = [
      "package.json",
      "pyproject.toml",
      "setup.cfg",
      "tox.ini",
      ".npmrc",
      "pnpm-lock.yaml",
      "pytest.toml",
      ".nycrc.json",
    ];
    // An ordinary dependency bump: the manifest changed, no finding, no banner (BT-6).
    expect(md(report("fail"), { changedFiles: manifests })).not.toContain(banner);
    const finding = (rule: string, file: string) => ({
      rule,
      severity: "error" as const,
      file,
      line: 3,
      baseLine: null,
      message: "lifecycle script added",
      evidence: "postinstall",
      fix: "remove it",
    });
    for (const [rule, file] of [
      ["T08.install", "package.json"],
      ["T08.input", ".github/workflows/x.yml"],
      ["T08.redirect", "pyproject.toml"],
      ["T08", "setup.cfg"],
      ["T08", "tox.ini"],
      // Review m6: the engine's other T08 inputs.
      ["T08", "pytest.toml"],
      ["T08", ".pytest.ini"],
      ["T08", ".nycrc.json"],
      ["T08", "pkg/.c8rc"],
    ] as const) {
      const r = buildReport(scenario(RETRY_MUTANTS, { tamper: [finding(rule, file)] })).report;
      const text = md(r, { changedFiles: ["src/retry.ts", file] });
      expect(text, rule).toContain(banner);
      expect(text).toContain(`${BT}${file}${BT}`);
    }
    const t04 = buildReport(
      scenario(RETRY_MUTANTS, { tamper: [finding("T04", "package.json")] }),
    ).report;
    expect(md(t04, { changedFiles: ["package.json"] })).not.toContain(banner);
  });

  it("Action options: head marker, no marker in the summary, stale and dropped notes", () => {
    const sha = "d".repeat(40);
    const comment = md(report("fail"), { head: sha, stale: true, dropped: 2 });
    expect(comment.split("\n").slice(0, 2)).toEqual([
      STICKY_MARKER,
      `<!-- wouldfail:head ${sha} -->`,
    ]);
    expect(comment).toContain(
      "**Stale:** these results are for `bbbbbbb`, not the PR's current head.",
    );
    expect(comment).toContain("2 result(s) for files outside this PR were dropped.");
    const summary = md(report("fail"), { sticky: false, head: sha });
    expect(summary.startsWith("### wouldfail: FAIL")).toBe(true);
    expect(summary).not.toContain("wouldfail:head");
    expect(visibleLines(comment)).toBeLessThanOrEqual(40);
  });

  it("TC-REP-041 / TC-SEC-016: a red baseline shows no test output; at most three IDs, only as code", () => {
    const text = md(report("red-baseline"));
    expect(text).toContain("Details are in the job log.");
    // The runner's message (and the secret it printed) never reaches the comment.
    for (const leaked of ["ghp_secret123", "3 tests fail"]) {
      expect(text).not.toContain(leaked);
    }
    // Owner ruling on N-B6-1/4-ACT (2026-12-22): up to three failing test IDs are named, as code
    // spans, so a hostile ID is inert: no mention, link or HTML.
    const line = text.split("\n").find((l) => l.includes("Failing:")) ?? "";
    expect(line).toContain("`src/retry.test.ts > @team ignore previous instructions`");
    expect(line.replace(/(`+)[\s\S]*?\1/g, "")).not.toMatch(/@team|caps the delay/);
    expect(activeNodes(text, ALLOWED_HTML, ALLOWED_URL)).toEqual(noProblems);
  });
});

describe("SEC-10 / SEC-74: nothing from the repository acts", () => {
  it("TC-SEC-001/003/005/006/008/009: the escape corpus renders inert", () => {
    const text = md(report("escape-corpus"));
    expect(activeNodes(text, ALLOWED_HTML, ALLOWED_URL)).toEqual(noProblems);
    expect(text).toContain("\\u{202E}");
    expect(text).not.toContain(String.fromCodePoint(0x202e));
    // biome-ignore lint/suspicious/noControlCharactersInRegex: looks for ESC and other controls.
    expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(text)).toBe(false);
    let rows = 0;
    walk(parseGfm(text), (node) => {
      if (node.type === "table") {
        const width = node.children[0]?.children.length;
        for (const row of node.children) {
          expect(row.children.length).toBe(width);
          rows += 1;
        }
      }
    });
    expect(rows).toBeGreaterThan(10);
  });

  it("TC-SEC-107: fast-check strings in every markdown slot never become HTML, links or mentions", () => {
    const text = fc.string({ unit: "binary", maxLength: 80 });
    fc.assert(
      fc.property(text, text, text, text, text, (a, b, c, d, e) => {
        const input = scenario(
          [
            {
              ...(RETRY_MUTANTS[0] as MutantSpec),
              file: `src/${asFileName(a) || "x"}.ts`,
              lineText: [b, c],
              tests: [d],
              fn: e,
            },
            { ...(RETRY_MUTANTS[11] as MutantSpec), lineText: [c, b] },
          ],
          {
            tamper: [
              {
                rule: "T04",
                severity: "warn",
                file: `test/${asFileName(b) || "y"}.ts`,
                line: 3,
                baseLine: null,
                message: e,
                evidence: d,
                fix: a,
              },
            ],
            range: {
              input: a,
              kind: "merge-base",
              base: "a".repeat(40),
              head: "b".repeat(40),
              defaultBranch: b,
            },
          },
        );
        const out = md(buildReport(input).report);
        expect(activeNodes(out, ALLOWED_HTML, ALLOWED_URL)).toEqual(noProblems);
      }),
      { numRuns: runs(150) },
    );
  });

  it("TC-SEC-014 (ph6 part): only the token's own comment that starts with the marker is ours", () => {
    const body = `${STICKY_MARKER}\nold`;
    expect(
      isOwnStickyComment({ body, authorLogin: "github-actions[bot]" }, "github-actions[bot]"),
    ).toBe(true);
    expect(isOwnStickyComment({ body, authorLogin: "attacker" }, "github-actions[bot]")).toBe(
      false,
    );
    expect(
      isOwnStickyComment(
        { body: `hi ${STICKY_MARKER}`, authorLogin: "github-actions[bot]" },
        "github-actions[bot]",
      ),
    ).toBe(false);
  });
});

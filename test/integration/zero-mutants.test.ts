/**
 * PE-27a and PE-28 through real runs: the same cases on vitest, jest and pytest. A change that
 * gives nothing to measure says so; an untested guard is flagged, a tested one passes.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, test } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import { FakeGitHubApi } from "../harness/fake-github-api.ts";
import {
  CALM_CONFIG,
  createFixtureRepo,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { ORIGIN_SETUP, readLastReport, stdoutJson, stop } from "../harness/hook.ts";
import { PYTHON, requirePython, SKIP_PY } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

const DEPS = join(dirname(dirname(fileURLToPath(import.meta.url))), ".deps");
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

type Lang = "vitest" | "jest" | "pytest";
const NODE_DEPS = { vitest: "vitest@4.1.12", jest: "jest@29.7.0" } as const;

/** QA C13: a missing runner skips its cases only off CI; under CI each one fails by name. */
function requireRunner(lang: Lang): void {
  if (lang === "pytest") {
    requirePython();
  } else if (!existsSync(join(DEPS, NODE_DEPS[lang]))) {
    throw new Error(`CI needs ${NODE_DEPS[lang]} in test/.deps`);
  }
}
const skipped = (lang: Lang) =>
  lang === "pytest"
    ? SKIP_PY
    : process.env["CI"] === undefined && !existsSync(join(DEPS, NODE_DEPS[lang]));
type Body = "base" | "guard" | "assignment" | "comment";

const JS: Readonly<Record<Body, string>> = {
  base: "  const n = items.length;\n  return n;",
  guard:
    "  if (!Array.isArray(items)) {\n    items = [];\n  }\n  const n = items.length;\n  return n;",
  assignment: "  const list = items;\n  const n = list.length;\n  return n;",
  comment: "  // How many there are.\n  const n = items.length;\n  return n;",
};
const PY: Readonly<Record<Body, string>> = {
  base: "    n = len(items)\n    return n",
  guard:
    "    if not isinstance(items, list):\n        items = []\n    n = len(items)\n    return n",
  assignment: "    seen = items\n    n = len(seen)\n    return n",
  comment: "    # How many there are.\n    n = len(items)\n    return n",
};
const CLAMP_JS =
  "export function cap(a, m) {\n  if (a > m) {\n    return m;\n  }\n  return a;\n}\n";
const CLAMP_PY = "def cap(a, m):\n    if a > m:\n        return m\n    return a\n";
const LOOSE_JS =
  "export function loose(a, b) {\n  if (a > b && b < 3) {\n    return a * 2;\n  }\n  return a - b;\n}\n";
const LOOSE_PY =
  "def loose(a, b):\n    if a > b and b < 3:\n        return a * 2\n    return a - b\n";

function project(lang: Lang, base: string, head: string, tests: [string, string], addedTest = "") {
  requireRunner(lang);
  const py = lang === "pytest";
  const src = py ? "pkg/a.py" : "src/a.js";
  const test = py ? "tests/test_a.py" : "test/a.test.js";
  const common: Record<string, string> = py
    ? {
        "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
        ".gitignore": ".venv\n__pycache__/\n",
        "pkg/__init__.py": "",
      }
    : {
        "package.json": JSON.stringify(
          lang === "vitest"
            ? { type: "module", devDependencies: { vitest: "*" } }
            : { devDependencies: { jest: "*" } },
        ),
      };
  const js = (text: string) =>
    lang === "jest"
      ? `${text.replace(/export function/g, "function")}module.exports = { ${[...text.matchAll(/export function (\w+)/g)].map((m) => m[1]).join(", ")} };\n`
      : text;
  const testText = (names: string, body: string) =>
    py
      ? `from pkg.a import ${names}\n\n\ndef test_it():\n    assert ${body.replace(" => ", " == ")}\n`
      : `${lang === "vitest" ? `import { expect, it } from "vitest";\nimport { ${names} } from "../src/a.js";` : `const { ${names} } = require("../src/a.js");`}\nit("it", () => {\n  expect(${body.split(" => ")[0]}).toEqual(${body.split(" => ")[1]});\n});\n`;
  const t = testText(...tests);
  const repo = createFixtureRepo({
    base: { ...common, ...CALM_CONFIG, [src]: py ? base : js(base), [test]: t },
    head: { [src]: py ? head : js(head), ...(addedTest === "" ? {} : { [test]: t + addedTest }) },
  });
  repos.push(repo);
  if (!py) {
    linkDeps(repo, NODE_DEPS[lang]);
  }
  return repo;
}

async function run(repo: FixtureRepo, lang: Lang, ...args: string[]) {
  const env = { PATH: process.env["PATH"], HOME: repo.home };
  const out = await runAsync(
    [
      "main...feature",
      "--format",
      "json",
      ...(lang === "pytest" ? ["--python", PYTHON as string] : []),
      ...args,
    ],
    repo.dir,
    env,
  );
  expect(out.stdout.trim().startsWith("{"), out.stderr).toBe(true);
  return { code: out.code, report: JSON.parse(out.stdout) as ReportV1 };
}

const size = (lang: Lang, which: Body) =>
  lang === "pytest"
    ? `def size(items):\n${PY[which]}\n`
    : `export function size(items) {\n${JS[which]}\n}\n`;

const LANGS: Lang[] = ["vitest", "jest", "pytest"];

describe.each(LANGS)("changes with little to break, on %s", (lang) => {
  const it = test.skipIf(skipped(lang));
  const py = lang === "pytest";
  const tested: [string, string] = ["size", "size([1, 2]) => 2"];

  it("PE-27a: an untested guard is flagged", async () => {
    const { report } = await run(
      project(lang, size(lang, "base"), size(lang, "guard"), tested),
      lang,
    );
    const guard = report.mutants.filter((m) => m.operator === "negate");
    expect(guard.map((m) => [m.replacement, m.status, m.escalated])).toEqual([
      [py ? "False" : "false", "survived", false],
    ]);
    expect(report.summary).toMatchObject({ verdict: "warn", score: 0 });
    expect(report.run.canaries.count).toBeGreaterThanOrEqual(2);
  }, 240_000);

  it("PE-27a: a tested guard passes", async () => {
    const body: [string, string] = ["size", py ? "size(None) => 0" : "size(null) => 0"];
    const repo = project(lang, size(lang, "base"), size(lang, "guard"), body);
    const { report, code } = await run(repo, lang);
    expect(report.mutants.map((m) => m.status)).toEqual(["killed"]);
    expect(report.summary).toMatchObject({ verdict: "pass", score: 1 });
    expect(code).toBe(0);
  }, 240_000);

  it("a plain assignment is nothing measured, and exits 0", async () => {
    const repo = project(lang, size(lang, "base"), size(lang, "assignment"), tested);
    const { report, code } = await run(repo, lang);
    expect(report.mutants).toEqual([]);
    expect(report.summary).toMatchObject({
      verdict: "unmeasured",
      scoreVerdict: "unmeasured",
      score: null,
      error: null,
    });
    // No pool runs, so there is no canary to be short of: this is not WF-E307 (PE-46).
    expect(report.run.canaries).toEqual({ count: 0, passed: 0 });
    expect(report.files.find((f) => f.role === "source")?.unmeasuredReason).toBe(
      "no break fits the changed lines",
    );
    expect(code).toBe(0);
  }, 240_000);

  it.each([
    ["warn", "T04", 0],
    ["fail", "T01", 1],
  ] as const)(
    "a tamper %s wins over nothing measured, which is still said",
    async (verdict, rule, exit) => {
      // A new test with no assertion (T04), or a new skipped one (T01), beside a plain assignment.
      const added = {
        T04: py
          ? "\n\ndef test_more():\n    size([1])\n"
          : 'it("more", () => {\n  size([1]);\n});\n',
        T01: py
          ? '\n\nimport pytest\n\n\n@pytest.mark.skip(reason="later")\ndef test_more():\n    assert size([1]) == 1\n'
          : 'it.skip("more", () => {\n  expect(size([1])).toEqual(1);\n});\n',
      }[rule];
      const repo = project(lang, size(lang, "base"), size(lang, "assignment"), tested, added);
      const { report, code } = await run(repo, lang);
      expect(report.mutants).toEqual([]);
      expect(report.tamper.map((f) => f.rule)).toEqual([rule]);
      expect(report.summary).toMatchObject({
        verdict,
        scoreVerdict: "unmeasured",
        tamperVerdict: verdict,
        score: null,
        error: null,
      });
      expect(code).toBe(exit);
      const python = py ? ["--python", PYTHON as string] : [];
      const agent = await runAsync(["main...feature", "--format", "agent", ...python], repo.dir, {
        PATH: process.env["PATH"],
        HOME: repo.home,
      });
      expect(agent.code).toBe(exit);
      expect(agent.stdout).toContain("Nothing was measured");
      expect(agent.stdout).toContain(rule);
      expect(agent.stdout).not.toMatch(/PASS|Every break was caught/);
    },
    240_000,
  );

  it("a new import is nothing measured: it can swap a module", async () => {
    const line = {
      vitest: 'import "node:path";',
      jest: 'require("node:path");',
      pytest: "import os",
    };
    const base = size(lang, "base");
    const repo = project(lang, base, `${line[lang]}\n${base}`, tested);
    const { report, code } = await run(repo, lang);
    expect(report.mutants).toEqual([]);
    expect(report.summary).toMatchObject({ verdict: "unmeasured", score: null, error: null });
    expect(code).toBe(0);
  }, 240_000);

  it("a comment is nothing to check", async () => {
    const { report, code } = await run(
      project(lang, size(lang, "base"), size(lang, "comment"), tested),
      lang,
    );
    expect(report.summary).toMatchObject({ verdict: "pass", score: null, scored: 0 });
    expect(report.files.every((f) => f.unmeasuredReason === null)).toBe(true);
    expect(code).toBe(0);
  }, 240_000);

  it("uncovered mutants are misses: fail from five up, warn below, all listed", async () => {
    const more = size(lang, "base") + (py ? `\n\n${LOOSE_PY}` : LOOSE_JS);
    const { report, code } = await run(project(lang, size(lang, "base"), more, tested), lang);
    const { summary } = report;
    expect(summary.scored).toBeGreaterThanOrEqual(5);
    expect(summary).toMatchObject({ verdict: "fail", score: 0, error: null });
    expect(summary.counts.uncovered).toBe(summary.scored);
    expect(report.mutants.filter((m) => m.status === "uncovered")).toHaveLength(summary.scored);
    expect(code).toBe(1);
    const clamp = size(lang, "base") + (py ? `\n\n${CLAMP_PY}` : CLAMP_JS);
    const small = await run(project(lang, size(lang, "base"), clamp, tested), lang);
    const counts = small.report.summary;
    expect(counts.excluded.equivalent).toBeGreaterThan(0);
    expect(counts.counts.uncovered).toBe(counts.scored);
    expect(counts.scored).toBeGreaterThan(0);
    expect(counts).toMatchObject({ verdict: counts.scored < 5 ? "warn" : "fail", score: 0 });
  }, 240_000);

  it("some equivalent, some killed, none survived is a normal pass", async () => {
    const base = py ? CLAMP_PY.replace("a > m", "a >  m") : CLAMP_JS.replace("a > m", "a >  m");
    const head = py ? CLAMP_PY : CLAMP_JS;
    const body: [string, string] = ["cap", "cap(5, 3) => 3"];
    // The boundary break of a clamp is excluded; the line's other break runs and is caught.
    const { report } = await run(project(lang, base, head, body), lang);
    expect(report.summary.excluded.equivalent).toBe(1);
    expect(report.summary.counts).toMatchObject({ survived: 0, uncovered: 0 });
    expect(report.summary).toMatchObject({ verdict: "pass", score: 1 });
  }, 240_000);
});

/** TC-SCR-033 (c) on the other surfaces: a plain assignment beside a new skipped test (T01). */
describe.skipIf(skipped("vitest"))("a tamper failure over nothing measured, on vitest", () => {
  const skippedTest = 'it.skip("more", () => {\n  expect(size([1])).toEqual(1);\n});\n';
  const change = () =>
    project(
      "vitest",
      size("vitest", "base"),
      size("vitest", "assignment"),
      ["size", "size([1, 2]) => 2"],
      skippedTest,
    );
  const both = { verdict: "fail", scoreVerdict: "unmeasured", score: null, error: null };

  it("the Action fails the gate; summary and comment say nothing was measured", async () => {
    const repo = change();
    const payload = prPayload({ base: repo.baseSha, head: repo.headSha });
    const analyze = stepEnv({
      event: "pull_request",
      payload,
      inputs: { mode: "analyze", "gate-mode": "gate" },
      workspace: repo.dir,
      extra: { HOME: repo.home },
    });
    const api = new FakeGitHubApi({ owner: "acme", repo: "widgets" });
    const apiUrl = await api.start();
    try {
      const result = await runStep(analyze, defaultEngine);
      const text = readFileSync(join(analyze.temp, "wouldfail", "results.json"), "utf8");
      const report = JSON.parse(text) as ReportV1;
      expect(report.mutants, result.stderr).toEqual([]);
      expect(report.summary).toMatchObject(both);
      expect(report.tamper.map((f) => f.rule)).toEqual(["T01"]);
      expect(result.code).toBe(1);
      expect(analyze.output().get("verdict")).toBe("fail");
      api.pulls.set(7, {
        head: { sha: repo.headSha },
        files: report.files.map((f) => f.path),
      });
      api.jobs.set("42/1", [{ name: "analyze", status: "completed", conclusion: "failure" }]);
      const reporting = stepEnv({
        event: "pull_request",
        payload,
        inputs: {
          mode: "report",
          "github-token": "report-token",
          "run-nonce": analyze.output().get("run-nonce") ?? "",
        },
        apiUrl,
      });
      try {
        reporting.writeResults(text);
        expect((await runStep(reporting)).code).toBe(0);
      } finally {
        reporting.cleanup();
      }
      const comment = api.comments.get(7)?.[0]?.body ?? "";
      for (const shown of [analyze.summary(), comment]) {
        expect(shown).toContain("wouldfail: FAIL");
        expect(shown).toContain("Nothing was measured");
        expect(shown).toContain("T01");
        expect(shown).not.toMatch(/\bPASS\b|Every break was caught/);
      }
    } finally {
      await api.stop();
      analyze.cleanup();
    }
  }, 240_000);

  it("the hook blocks, and the reason says nothing was measured", async () => {
    const repo = change();
    for (const command of ORIGIN_SETUP.split(" && ")) {
      repo.git(command.split(" ").slice(1));
    }
    const first = await stop(repo);
    const block = stdoutJson(first);
    expect(block.decision, first.log).toBe("block");
    expect(block.reason).toContain("wouldfail: FAIL");
    expect(block.reason).toContain("Nothing was measured");
    expect(block.reason).toContain("T01");
    expect(block.reason).not.toMatch(/\bPASS\b|Every break was caught/);
    const report = readLastReport(repo);
    expect(report.mutants).toEqual([]);
    expect(report.summary).toMatchObject(both);
  }, 240_000);
});

describe.skipIf(SKIP_PY)("type hints, on pytest", () => {
  it("only hints in a function header is nothing to check; a new default is not", async () => {
    const base = "def size(items, extra=0):\n    n = len(items)\n    return n\n";
    const hinted = base.replace("items, extra=0", "items: list, extra: int = 0");
    const tested: [string, string] = ["size", "size([1, 2]) => 2"];
    const hints = await run(project("pytest", base, hinted, tested), "pytest");
    expect(hints.report.summary).toMatchObject({ verdict: "pass", scored: 0 });
    expect(hints.report.files[0]?.unmeasuredReason).toBeNull();
    const head = hinted.replace("= 0", "= None");
    const other = await run(project("pytest", base, head, tested), "pytest");
    expect(other.report.summary).toMatchObject({ verdict: "unmeasured", score: null });
  }, 240_000);
});

describe.skipIf(skipped("vitest"))("enum values, on vitest", () => {
  it("a changed value is nothing measured; a new declare enum is nothing to check", async () => {
    requireRunner("vitest");
    const text = 'export enum Role {\n  Admin = "admin",\n}\n';
    for (const [head, verdict] of [
      [text.replace('"admin"', '"root"'), "unmeasured"],
      [`${text}declare enum Other {\n  A = 1,\n}\n`, "pass"],
    ] as const) {
      const repo = createFixtureRepo({
        base: {
          "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
          ...CALM_CONFIG,
          "src/a.ts": text,
          "test/a.test.ts":
            'import { expect, it } from "vitest";\nimport { Role } from "../src/a.ts";\nit("r", () => {\n  expect(Role.Admin).toBeDefined();\n});\n',
        },
        head: { "src/a.ts": head },
      });
      repos.push(repo);
      linkDeps(repo, NODE_DEPS.vitest);
      const { report, code } = await run(repo, "vitest");
      expect(report.mutants).toEqual([]);
      expect(report.summary).toMatchObject({ verdict, scored: 0, error: null });
      expect(code).toBe(0);
    }
  }, 240_000);
});

describe.skipIf(skipped("vitest"))("every mutant excluded, on vitest", () => {
  const cfg = (text: Record<string, unknown>) => JSON.stringify({ minTimeout: 30, ...text });

  it("all equivalent is nothing measured; failOnUnmeasured makes it exit 1", async () => {
    requireRunner("vitest");
    for (const on of [false, true]) {
      const config = cfg({ operators: { negate: false }, failOnUnmeasured: on });
      const repo = createFixtureRepo({
        base: {
          "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
          "wouldfail.config.json": config,
          "src/a.js": CLAMP_JS.replace("a > m", "a >  m"),
          "test/a.test.js":
            'import { expect, it } from "vitest";\nimport { cap } from "../src/a.js";\nit("c", () => {\n  expect(cap(5, 3)).toBe(3);\n});\n',
        },
        head: { "src/a.js": CLAMP_JS },
      });
      repos.push(repo);
      linkDeps(repo, "vitest@4.1.12");
      const { report, code } = await run(repo, "vitest");
      expect(report.mutants.map((m) => m.status)).toEqual(["equivalent"]);
      expect(report.summary).toMatchObject({ verdict: "unmeasured", score: null, error: null });
      expect(report.files[0]?.unmeasuredReason).toBe("every break was equivalent or suppressed");
      expect(code).toBe(on ? 1 : 0);
    }
  }, 240_000);
});

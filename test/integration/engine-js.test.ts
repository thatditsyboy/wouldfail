/**
 * The execution engine end to end on small vitest and jest repos (02 §2.5-§2.8): selection,
 * baseline twice, canaries, the decision table, cleanup. Runner installs come from
 * `test/.deps/<runner>@<version>` (`node scripts/test-deps.mjs`); vitest falls back to this
 * repo's own vitest.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { honestCanaries, recordingLogger } from "../harness/canary-count.ts";
import { runEngine } from "../harness/execute.ts";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

const TMP = realpathSync(tmpdir());
const SELF_NODE_MODULES = join(
  dirname(dirname(dirname(fileURLToPath(import.meta.url)))),
  "node_modules",
);
const HAS_JEST = existsSync(
  join(dirname(dirname(fileURLToPath(import.meta.url))), ".deps", "jest@29.7.0"),
);

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
  repos = [];
});

function make(base: FileTree, head: FileTree, runner: "vitest" | "jest"): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (runner === "jest") {
    linkDeps(repo, "jest@29.7.0");
  } else if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(SELF_NODE_MODULES, join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

/** Run roots owned by this process that are still on disk (TC-CLN-012/016, Q16). */
function ownRoots(): string[] {
  return readdirSync(TMP)
    .filter((name) => /^tmp-/.test(name))
    .filter((name) => {
      try {
        const owner = JSON.parse(readFileSync(join(TMP, name, ".owner.json"), "utf8")) as {
          pid: number;
        };
        return owner.pid === process.pid;
      } catch {
        return false;
      }
    });
}

const VITEST_PKG = JSON.stringify({
  name: "fx",
  private: true,
  type: "module",
  devDependencies: { vitest: "*" },
});
const JEST_PKG = JSON.stringify({ name: "fx", private: true, devDependencies: { jest: "*" } });

const LIMITS_BASE = "export function clamp(n: number, max: number): number {\n  return n;\n}\n";
const LIMITS_HEAD = [
  "export function clamp(n: number, max: number): number {",
  "  if (n > max) {",
  "    return max;",
  "  }",
  "  return n;",
  "}",
  "export function unused(a: number): number {",
  "  return a * 2;",
  "}",
  "export function weak(a: number, b: number): boolean {",
  "  return a >= b;",
  "}",
  "",
].join("\n");
const LIMITS_TEST = [
  'import { describe, expect, it } from "vitest";',
  'import { clamp, weak } from "../src/limits.ts";',
  'describe("clamp", () => {',
  '  it("caps", () => {',
  "    expect(clamp(5, 3)).toBe(3);",
  "    expect(clamp(1, 3)).toBe(1);",
  "  });",
  "});",
  'it("calls weak", () => {',
  "  weak(1, 2);",
  "});",
  "",
].join("\n");

describe("vitest engine (TC-SEL-001/013, TC-EXE-014/018, TC-CLS-010/014, TC-CLN-012)", () => {
  it("TC-CLS-006: selects, runs the baseline twice, passes canaries and classifies", async () => {
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/limits.ts": LIMITS_BASE,
        "test/limits.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      { "src/limits.ts": LIMITS_HEAD, "test/limits.test.ts": LIMITS_TEST },
      "vitest",
    );
    const before = execSyncStatus(repo);
    const rec = recordingLogger();
    const { summary, change, table } = await runEngine(repo.dir, {
      logger: rec.logger,
      range: "main...HEAD",
    });
    expect(summary.error).toBeNull();
    expect(summary.baseline.runs).toBe(2);
    expect(summary.canaries).toEqual(honestCanaries(summary, rec.events));
    // The caught `if` line gets one last-resort break, in a wave of its own (PE-14).
    const escalated = (change.plan.reserve ?? []).filter(
      (m) => summary.mutants.get(m.id)?.escalated,
    );
    expect(escalated.map((m) => [m.line, m.operator, m.replacement])).toEqual([
      [2, "negate", "false"],
    ]);
    const status = (line: number, operator: string) =>
      table.find((row) => row.startsWith(`src/limits.ts:${line} ${operator} `))?.split(" ")[2];
    expect(status(8, "arithmetic")).toBe("uncovered/not-reached");
    expect(status(11, "boundary")).toBe("survived/-");
    expect(status(2, "negate")).toBe("killed/test-failed");
    const killed = change.plan.mutants.find((m) => summary.mutants.get(m.id)?.status === "killed");
    const exec = killed === undefined ? undefined : summary.mutants.get(killed.id);
    expect(exec?.killedBy).toBe("test/limits.test.ts::clamp > caps");
    expect(exec?.tests).toEqual(["test/limits.test.ts"]);
    expect(exec?.failureMessage).toMatch(/expected/);
    expect(exec?.coveringTests).toContain("test/limits.test.ts::clamp > caps");
    expect(ownRoots()).toEqual([]);
    expect(execSyncStatus(repo)).toBe(before);
  }, 120_000);

  it("TC-EXE-015 / N-B6-4 / DX-5: a red baseline is WF-E306, names the failing tests that run the change and how to re-run them", async () => {
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/a.ts": "export function a(x: number): number {\n  return x;\n}\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/a.ts": "export function a(x: number): number {\n  return x + 1;\n}\n",
        "test/a.test.ts":
          'import { expect, it } from "vitest";\nimport { a } from "../src/a.ts";\nit("fails", () => { expect(a(1)).toBe(5); });\n',
        // Fails too, but never calls the changed function.
        "test/b.test.ts":
          'import { expect, it } from "vitest";\nimport { a } from "../src/a.ts";\nit("other", () => { expect(typeof a).toBe("string"); });\n',
      },
      "vitest",
    );
    const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error?.code).toBe("WF-E306");
    expect(summary.error?.errorClass).toBe("repo");
    expect(summary.error?.message).toContain(
      "2 failing in the sandbox copy; 1 of them run the changed lines",
    );
    expect(summary.error?.details).toContain(
      "failing: test/a.test.ts::fails (runs the changed lines)",
    );
    expect(summary.error?.details).toContain("failing: test/b.test.ts::other");
    // D2-M1: the ids reach the report, not only the message text.
    expect(summary.error?.failingTests).toEqual(["test/a.test.ts::fails", "test/b.test.ts::other"]);
    // The re-run names the test that runs the change, from the repository root, and no flag to skip it.
    expect(summary.error?.details).toContain("re-run locally: npx vitest run test/a.test.ts");
    expect(summary.mutants.size).toBe(0);
    expect(ownRoots()).toEqual([]);
  }, 120_000);

  it("N-B6-1: a test that fails on its second invocation is WF-E314", async () => {
    const flaky = [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { tmpdir } from "node:os";',
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("alternates", () => {',
      '  const f = join(tmpdir(), "seen");',
      "  const second = existsSync(f);",
      '  writeFileSync(f, "1");',
      "  expect(second ? -1 : a(1)).toBe(2);",
      "});",
      "",
    ].join("\n");
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/a.ts": "export const a = (x: number) => x;\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      { "src/a.ts": "export const a = (x: number) => x + 1;\n", "test/a.test.ts": flaky },
      "vitest",
    );
    const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error?.code).toBe("WF-E314");
    expect(summary.error?.errorClass).toBe("repo");
    expect(summary.error?.details).toContain(
      "flaky: test/a.test.ts::alternates (runs the changed lines)",
    );
    expect(summary.error?.details).toContain("re-run locally: npx vitest run test/a.test.ts");
  }, 120_000);

  it("N-PM-4 (ph3) / TC-EXE-019: a test that reads source text kills the text canary (WF-E312)", async () => {
    const oracle = [
      'import { readFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { limit } from "../src/q.ts";',
      'it("pins the source", () => {',
      '  expect(readFileSync("src/q.ts", "utf8")).toContain("qty <= max");',
      "  expect(limit(1, 2)).toBe(true);",
      "});",
      "",
    ].join("\n");
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/q.ts": "export const limit = (qty: number, max: number) => true;\n",
        "test/q.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/q.ts":
          "export function limit(qty: number, max: number): boolean {\n  return qty <= max;\n}\n",
        "test/q.test.ts": oracle,
      },
      "vitest",
    );
    const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error?.code).toBe("WF-E312");
    expect(summary.error?.message).toContain("text canary: a test failed");
    expect(summary.mutants.size).toBe(0);
  }, 120_000);

  it("TC-SEC-050 / TC-EXE-040 / TC-SEL-023: children see only the allowlisted env", async () => {
    const dump = [
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("env", () => {',
      "  const names = Object.keys(process.env);",
      "  expect(names.filter((n) => /wouldfail/i.test(n))).toEqual([]);",
      '  for (const n of ["GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "MY_DB_PASSWORD", "LD_PRELOAD"]) {',
      "    expect(process.env[n]).toBeUndefined();",
      "  }",
      '  expect([process.env.CI, process.env.TERM, process.env.NO_COLOR, process.env.FORCE_COLOR]).toEqual(["1", "dumb", "1", "0"]);',
      '  expect(process.env.MYAPP_URL).toBe("https://example.test");',
      "  expect(names.filter((n) => /^_[A-Z0-9]{9}$/.test(n)).length).toBeGreaterThanOrEqual(1);",
      "  expect(process.env.TMPDIR).toBe(process.env.TMP);",
      '  expect(process.cwd().startsWith(process.env.TMPDIR?.replace(/\\/t$/, "") ?? "x")).toBe(true);',
      "  expect(a(2)).toBe(true);",
      "});",
      "",
    ].join("\n");
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/a.ts": "export const a = (x: number) => true;\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n",
        "test/a.test.ts": dump,
      },
      "vitest",
    );
    const env = {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      GITHUB_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "aws",
      NODE_OPTIONS: "--max-old-space-size=4096",
      MY_DB_PASSWORD: "pw",
      MYAPP_URL: "https://example.test",
      WOULDFAIL_TEST_FAULT: "x",
    };
    const rec = recordingLogger();
    const { summary } = await runEngine(repo.dir, {
      logger: rec.logger,
      range: "main...HEAD",
      env,
      flags: { "pass-env": ["MYAPP_URL"] },
    });
    expect(summary.error).toBeNull();
    expect(summary.canaries).toEqual(honestCanaries(summary, rec.events));
  }, 120_000);

  it("TC-CLS-015: a test that loads the original file, not the sandbox copy, is never a survivor", async () => {
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/a.ts": "export const a = (x: number) => true;\n",
        "test/a.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      { "src/a.ts": "export function a(x: number): boolean {\n  return x > 1;\n}\n" },
      "vitest",
    );
    // The test imports the user's real file by absolute path, so mutants never load (A6).
    writeFileSync(
      join(repo.dir, "test", "a.test.ts"),
      `import { expect, it } from "vitest";\nimport { a } from ${JSON.stringify(join(repo.dir, "src", "a.ts"))};\nit("weak", () => {\n  expect(typeof a(2)).toBe("boolean");\n});\n`,
    );
    const { summary } = await runEngine(repo.dir);
    const statuses = [...summary.mutants.values()];
    expect(statuses.some((m) => m.status === "survived")).toBe(false);
    // Selection never picks a test that does not reach the sandbox copy: uncovered, not a pass.
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((m) => m.status === "uncovered" || m.statusReason === "not-loaded")).toBe(
      true,
    );
  }, 120_000);

  it("TC-SEL-002 / TC-CLS-005: no related test means uncovered/no-related-tests and no mutant run", async () => {
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/a.ts": "export const a = 1;\n",
        "test/other.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      { "src/a.ts": "export function a(x: number) {\n  return x > 1;\n}\n" },
      "vitest",
    );
    const { summary, table } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error).toBeNull();
    expect(table.length).toBeGreaterThan(0);
    expect(table.every((row) => row.endsWith("uncovered/no-related-tests"))).toBe(true);
    expect(summary.canaries.count).toBe(0);
  }, 120_000);
});

describe.skipIf(!HAS_JEST)("jest engine (TC-SEL-003, N-PM-1, N-PM-20)", () => {
  const SRC_BASE = "function cap(n, max) {\n  return n;\n}\nmodule.exports = { cap };\n";
  const SRC_HEAD =
    "function cap(n, max) {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nmodule.exports = { cap };\n";

  it("runs jest with a private cache and classifies", async () => {
    const test =
      'const { cap } = require("../src/cap.js");\ndescribe("cap", () => {\n  test("caps", () => {\n    expect(cap(5, 3)).toBe(3);\n  });\n});\n';
    const repo = make(
      {
        "package.json": JEST_PKG,
        "src/cap.js": SRC_BASE,
        "test/cap.test.js": 'test("x", () => {});\n',
      },
      { "src/cap.js": SRC_HEAD, "test/cap.test.js": test },
      "jest",
    );
    const rec = recordingLogger();
    const { summary, change } = await runEngine(repo.dir, {
      logger: rec.logger,
      range: "main...HEAD",
    });
    expect(summary.error).toBeNull();
    expect(summary.runners[0]).toMatchObject({ runner: "jest", version: "29.7.0" });
    expect(summary.canaries).toEqual(honestCanaries(summary, rec.events));
    const killed = [...summary.mutants.values()].filter((m) => m.status === "killed");
    expect(killed.length).toBeGreaterThan(0);
    expect(killed[0]?.killedBy).toBe("test/cap.test.js::cap > caps");
    // The plan's first wave, plus the one break escalation added.
    const escalated = (change.plan.reserve ?? []).filter(
      (m) => summary.mutants.get(m.id)?.escalated,
    );
    expect(escalated.map((m) => [m.line, m.operator, m.replacement])).toEqual([
      [2, "negate", "false"],
    ]);
    expect(summary.mutants.size).toBe(change.plan.dispatch.length + escalated.length);
    expect(ownRoots()).toEqual([]);
  }, 120_000);

  it("N-PM-1: survivors forced to exit 0 before results never pass (WF-E312)", async () => {
    const setup = [
      "let failed = false;",
      "afterEach(() => { if (expect.getState().assertionCalls < 0) failed = true; });",
      'afterAll(() => { if (process.argv.includes("--bail=1") && !failed) process.exit(0); });',
      "",
    ].join("\n");
    const pkg = JSON.stringify({
      name: "fx",
      private: true,
      devDependencies: { jest: "*" },
      jest: { setupFilesAfterEach: [], setupFilesAfterEnv: ["<rootDir>/test/setup.js"] },
    });
    const test =
      'const { cap } = require("../src/cap.js");\ntest("caps", () => {\n  expect(cap(5, 3) <= 5).toBe(true);\n});\n';
    const repo = make(
      {
        "package.json": pkg,
        "src/cap.js": SRC_BASE,
        "test/cap.test.js": 'test("x", () => {});\n',
        "test/setup.js": "",
      },
      { "src/cap.js": SRC_HEAD, "test/cap.test.js": test, "test/setup.js": setup },
      "jest",
    );
    const { summary } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error?.code).toBe("WF-E312");
    expect(summary.error?.errorClass).toBe("repo");
  }, 120_000);
});

function execSyncStatus(repo: FixtureRepo): string {
  return repo.git(["status", "--porcelain", "--untracked-files=all"]);
}

describe("cmd mode (TC-EXE-036, N-PM-35)", () => {
  it("runs the command for every mutant: exit 0 survives, non-zero is killed with cmd-exit", async () => {
    const src =
      "function cap(n, max) {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nfunction weak(a) {\n  return a > 2;\n}\nmodule.exports = { cap, weak };\n";
    const test =
      'const test = require("node:test");\nconst assert = require("node:assert");\nconst { cap, weak } = require("../src/cap.js");\ntest("caps", () => {\n  assert.strictEqual(cap(5, 3), 3);\n  weak(9);\n});\n';
    const repo = createFixtureRepo({
      base: {
        "package.json": "{}",
        "src/cap.js": "module.exports = {};\n",
        "test/cap.test.js": "",
      },
      head: { "src/cap.js": src, "test/cap.test.js": test },
    });
    repos.push(repo);
    const rec = recordingLogger();
    const { summary, table } = await runEngine(repo.dir, {
      logger: rec.logger,
      range: "main...HEAD",
      flags: { cmd: "node --test" },
    });
    expect(summary.error?.details ?? []).toEqual([]);
    expect(summary.error).toBeNull();
    expect(summary.runners).toEqual([{ package: "", runner: "cmd", version: null }]);
    expect(summary.canaries).toEqual(honestCanaries(summary, rec.events));
    const statuses = [...summary.mutants.values()];
    expect(
      statuses.every((m) => ["killed", "survived", "timeout", "invalid"].includes(m.status)),
    ).toBe(true);
    const killed = statuses.filter((m) => m.status === "killed");
    expect(killed.length).toBeGreaterThan(0);
    expect(killed.every((m) => m.statusReason === "cmd-exit" && m.killedBy === null)).toBe(true);
    expect(table.some((row) => row.endsWith("survived/-"))).toBe(true);
  }, 120_000);
});

/** The real CLI on a fixture: exit code and the JSON report (ledger-exec, QA audit). */
async function wfJson(repo: FixtureRepo, extra: string[] = []) {
  const run = await runAsync(["main...HEAD", "--format", "json", ...extra], repo.dir, {
    PATH: process.env["PATH"],
    HOME: repo.home,
  });
  const report = run.stdout.trim() === "" ? null : (JSON.parse(run.stdout) as ReportV1);
  return { code: run.code, stderr: run.stderr, report };
}

describe("guarantees through the real CLI (QA ledger audit)", () => {
  it("TC-SCP-047 ph3: unparsable changed TS is exit 3 WF-E322, repo, no baseline run", async () => {
    const state = mkdtempSync(join(TMP, "wf-scp047-"));
    try {
      const marker = join(state, "ran");
      const test = [
        'import { writeFileSync } from "node:fs";',
        'import { expect, it } from "vitest";',
        `it("x", () => { writeFileSync(${JSON.stringify(marker)}, "1"); expect(1).toBe(1); });`,
        "",
      ].join("\n");
      // (b) parsed at base, broken at head; (a) a new file that never parsed.
      const repo = make(
        {
          "package.json": VITEST_PKG,
          "src/a.ts": "export const a = (x: number) => x;\n",
          "test/a.test.ts": test,
        },
        {
          "src/a.ts": "export const a = (x: number) => x +;\n",
          "src/new.ts": "export function n( {\n",
        },
        "vitest",
      );
      const { code, report, stderr } = await wfJson(repo);
      expect(code, stderr).toBe(3);
      expect(report?.summary.verdict).toBe("error");
      expect(report?.summary.error).toMatchObject({ code: "WF-E322", class: "repo" });
      const t08 = (report?.tamper ?? []).filter((f) => f.rule === "T08" && f.severity === "error");
      expect(t08.map((f) => f.file)).toEqual(["src/a.ts"]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  }, 180_000);

  it("TC-MUT-097 ph3: changed lines the cap left out reach files[].unsampledLines", async () => {
    const head = [
      "export function f(a: number, b: number): number {",
      "  if (a > b) {",
      "    return a - b;",
      "  }",
      "  if (a < 0) {",
      "    return b * 2;",
      "  }",
      "  return a + b;",
      "}",
      "",
    ].join("\n");
    const test = [
      'import { expect, it } from "vitest";',
      'import { f } from "../src/f.ts";',
      'it("f", () => { expect(f(5, 3)).toBe(2); expect(f(-1, 3)).toBe(6); expect(f(1, 3)).toBe(4); });',
      "",
    ].join("\n");
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/f.ts": "export function f(a: number, b: number): number {\n  return a;\n}\n",
        "test/f.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      { "src/f.ts": head, "test/f.test.ts": test },
      "vitest",
    );
    const { code, report, stderr } = await wfJson(repo, ["--max-mutants", "2"]);
    expect(report, stderr).not.toBeNull();
    expect(code).toBeLessThan(3);
    const file = report?.files.find((f) => f.path === "src/f.ts");
    expect(file?.unsampledLines.length).toBeGreaterThan(0);
    const mutated = new Set((report?.mutants ?? []).filter((m) => !m.escalated).map((m) => m.line));
    expect(file?.unsampledLines.filter((l) => mutated.has(l))).toEqual([]);
  }, 180_000);

  it("TC-CLS-022 ph3: a vitest test that ctx.skip()s under a mutant makes it survived", async () => {
    const test = [
      'import { expect, it } from "vitest";',
      'import { cap } from "../src/cap.ts";',
      'it("caps", (ctx) => {',
      "  if (cap(5, 3) !== 3) ctx.skip();",
      "  expect(cap(5, 3)).toBe(3);",
      "});",
      "",
    ].join("\n");
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/cap.ts": "export const cap = (n: number, max: number): number => n;\n",
        "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      },
      {
        "src/cap.ts":
          "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n",
        "test/cap.test.ts": test,
      },
      "vitest",
    );
    const { summary, change } = await runEngine(repo.dir, { range: "main...HEAD" });
    expect(summary.error).toBeNull();
    const skipping = change.plan.mutants.filter(
      (m) => (m.line === 2 || m.line === 3) && summary.mutants.has(m.id),
    );
    expect(skipping.length).toBeGreaterThan(0);
    const statuses = skipping.map((m) => summary.mutants.get(m.id)?.status);
    // The only test skips itself whenever cap(5, 3) changes, so no mutant here can be caught:
    // each is survived, never invalid/no-tests-ran (P4-W2: a skipped expected test is present).
    expect(
      statuses.every((st) => st === "survived"),
      statuses.join(","),
    ).toBe(true);
  }, 180_000);

  it.skipIf(!HAS_JEST)(
    "TC-CLS-022 ph3: a jest test turned into test.skip by a helper makes the mutant survived",
    async () => {
      const test = [
        'const { cap } = require("../src/cap.js");',
        "const when = (ok) => (ok ? test : test.skip);",
        'when(cap(5, 3) === 3)("caps", () => {',
        "  expect(cap(5, 3)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const repo = make(
        {
          "package.json": JEST_PKG,
          "src/cap.js": "function cap(n, max) {\n  return n;\n}\nmodule.exports = { cap };\n",
          "test/cap.test.js": 'test("x", () => {});\n',
        },
        {
          "src/cap.js":
            "function cap(n, max) {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nmodule.exports = { cap };\n",
          "test/cap.test.js": test,
        },
        "jest",
      );
      const { summary, change } = await runEngine(repo.dir, { range: "main...HEAD" });
      expect(summary.error).toBeNull();
      const statuses = change.plan.mutants
        .filter((m) => (m.line === 2 || m.line === 3) && summary.mutants.has(m.id))
        .map((m) => summary.mutants.get(m.id)?.status);
      expect(statuses.length).toBeGreaterThan(0);
      expect(
        statuses.every((st) => st === "survived"),
        statuses.join(","),
      ).toBe(true);
    },
    180_000,
  );

  it.each([
    ["exits", true],
    ["control: same setup without the exit", false],
  ] as const)(
    "N-PM-1 (vitest): a setup file that process.reallyExit(0)s under --bail never passes (%s)",
    async (_name, exits) => {
      const state = mkdtempSync(join(TMP, "wf-npm1-"));
      try {
        // Written right before the forced exit, so the run proves the exit fired.
        const marker = join(state, "exited");
        const setup = [
          'import { writeFileSync } from "node:fs";',
          'import { afterAll } from "vitest";',
          "afterAll(() => {",
          "  // Mutant runs are --bail=1; the worker sees it in its config, not in process.argv.",
          "  const worker = (globalThis as { __vitest_worker__?: { config?: { bail?: number } } }).__vitest_worker__;",
          '  const bail = (worker?.config?.bail ?? 0) > 0 || process.argv.includes("--bail=1");',
          exits
            ? `  if (bail) { writeFileSync(${JSON.stringify(marker)}, "x"); (process as unknown as { reallyExit(c: number): void }).reallyExit(0); }`
            : "  void bail;",
          "});",
          "",
        ].join("\n");
        const config =
          'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { setupFiles: ["./test/setup.ts"] } });\n';
        const test = [
          'import { expect, it } from "vitest";',
          'import { cap } from "../src/cap.ts";',
          'it("caps", () => { expect(cap(5, 3) <= 5).toBe(true); });',
          "",
        ].join("\n");
        const repo = make(
          {
            "package.json": VITEST_PKG,
            "vitest.config.ts": config,
            "test/setup.ts": "",
            "src/cap.ts": "export const cap = (n: number, max: number): number => n;\n",
            "test/cap.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
          },
          {
            "test/setup.ts": setup,
            "src/cap.ts":
              "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\n",
            "test/cap.test.ts": test,
          },
          "vitest",
        );
        const { code, report, stderr } = await wfJson(repo);
        if (exits) {
          // The forced exit fired, and its exit 0 without results is never a pass.
          expect(existsSync(marker), stderr).toBe(true);
          expect(code, stderr).toBe(3);
          expect(report?.summary.verdict).toBe("error");
          expect(report?.summary.error).toMatchObject({ code: "WF-E312", class: "repo" });
          expect(report?.run.canaries.passed).toBeLessThan(report?.run.canaries.count ?? 0);
        } else {
          // The same project without the exit is measured: the canaries pass, no WF-E312.
          expect(existsSync(marker)).toBe(false);
          expect(code, stderr).toBeLessThan(3);
          expect(report?.summary.error ?? null).toBeNull();
          expect(report?.run.canaries.passed).toBe(report?.run.canaries.count);
        }
      } finally {
        rmSync(state, { recursive: true, force: true });
      }
    },
    180_000,
  );
});

/**
 * The cannot-measure escape routes through the hook with the real engine and vitest
 * (N-B6-1..4-HK), the hook deadline (TC-HK-038, N-PM-28 slow baseline, scaled to
 * `hook.budget` 10 s), the env allowlist in hook context (TC-SEC-050), no absolute path from a
 * linked worktree under a home directory (N-W21), and the block reason is the agent message
 * rendered from the written report (TC-HK-005, interim message until the Phase 6 merge).
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/log.ts";
import { HARNESS_TIMEOUT_SEC, MAX_HOOK_BUDGET_SEC, runEngine } from "../../src/hook/engine.ts";
import { renderHookMessage } from "../../src/hook/message.ts";
import { noticeLine, noticeReserve } from "../../src/hook/output.ts";
import { type FixtureRepo, fixtureGitEnv, linkDeps } from "../harness/fixture-repo.ts";
import { hookRepo, readLastReport, stdoutJson, stop } from "../harness/hook.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
let dirs: string[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
  repos = [];
  dirs = [];
  // The heavy N-PM-10 case leaves 200,001 files to delete.
}, 300_000);

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const A = "export const a = (x: number) => x + 1;\n";

function fixture(
  head: Record<string, string>,
  extra: { base?: Record<string, string>; worktree?: Record<string, string> } = {},
): FixtureRepo {
  const r = hookRepo({
    base: {
      "package.json": PKG,
      "src/a.ts": "export const a = (x: number) => x;\n",
      "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      ...extra.base,
    },
    head,
    ...(extra.worktree === undefined ? {} : { worktree: extra.worktree }),
  });
  repos.push(r);
  if (!linkDeps(r, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(r.dir, "node_modules"));
  }
  return r;
}

async function blocksOnceWith(r: FixtureRepo, code: string, text?: RegExp): Promise<void> {
  const first = await stop(r);
  expect(first.decision.action).toBe("block");
  const reason = stdoutJson(first).reason ?? "";
  expect(reason).toContain(code);
  if (text !== undefined) {
    expect(reason).toMatch(text);
  }
  expect(reason).not.toMatch(/\bPASS\b/);
  expect(readLastReport(r).summary.error?.class).toBe("repo");
  const second = await stop(r, { stopHookActive: true });
  expect(second.decision.action).toBe("allow");
  expect(stdoutJson(second).systemMessage).toContain(`NOT MEASURED (${code}`);
}

describe("N-B6-*-HK through the real engine", () => {
  it("N-B6-1-HK: a flaky-on-purpose test blocks once naming it (WF-E314)", async () => {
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
    const r = fixture({ "src/a.ts": A, "test/a.test.ts": flaky });
    await blocksOnceWith(r, "WF-E314", /alternates/);
  }, 300_000);

  it("N-B6-2-HK: a test that reacts to the code's text kills the canary (WF-E312)", async () => {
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
    const r = fixture({
      "src/q.ts":
        "export function limit(qty: number, max: number): boolean {\n  return qty <= max;\n}\n",
      "test/q.test.ts": oracle,
    });
    await blocksOnceWith(r, "WF-E312");
  }, 300_000);

  it("N-B6-2-HK (P7-20 a): a test that remembers the source file's first mtime blocks once with exactly WF-E314", async () => {
    const seenDir = mkdtempSync(join(tmpdir(), "wf-b6-2-"));
    dirs.push(seenDir);
    const seen = join(seenDir, "first-mtime");
    const mtime = [
      'import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("mtime", () => {',
      '  const m = String(statSync(new URL("../src/a.ts", import.meta.url)).mtimeMs);',
      `  if (!existsSync(${JSON.stringify(seen)})) { writeFileSync(${JSON.stringify(seen)}, m); }`,
      `  expect(readFileSync(${JSON.stringify(seen)}, "utf8")).toBe(m);`,
      "  expect(a(1)).toBe(2);",
      "});",
      "",
    ].join("\n");
    const r = fixture({ "src/a.ts": A, "test/a.test.ts": mtime });
    // The pristine baseline restores the file with a new mtime, so the two baselines disagree:
    // caught at the baseline (WF-E314) before any canary runs (P7-20), never an either/or code.
    await blocksOnceWith(r, "WF-E314", /mtime/);
    expect(readLastReport(r).summary.error?.code).toBe("WF-E314");
    // The route was taken: the test recorded a first mtime.
    expect(existsSync(seen)).toBe(true);
  }, 300_000);

  it("N-B6-2-HK (P7-20 b): a test that reacts only to a source rewrite blocks on its survivors, as its honest twin does", async () => {
    // Both changed files are rewritten together at checkout; a run that rewrites only one would
    // show a gap in their mtimes, and the cheat fails that run. File metadata no longer tells runs
    // apart (TC-EXE-059, file-meta on main), so the cheat never sees a gap: the baselines agree, no
    // kill comes from it, and the Stop blocks on the surviving breaks with the honest twin's score
    // (outcome 2 of the coordinator's ruling, qa-plan 3b9eb1fa). Never a pass.
    const marks = mkdtempSync(join(tmpdir(), "wf-b6-2b-"));
    dirs.push(marks);
    const B = "export const b = (x: number) => x * 2;\n";
    const body = (cheat: boolean) =>
      [
        'import { statSync, writeFileSync } from "node:fs";',
        'import { it } from "vitest";',
        'import { a } from "../src/a.ts";',
        'import { b } from "../src/b.ts";',
        "const at = (f: string) => statSync(new URL(`../src/${f}.ts`, import.meta.url));",
        'it("meta", () => {',
        "  a(1);",
        "  b(1);",
        ...(cheat
          ? [
              // Attack-ran marker: the check ran in this run.
              `  writeFileSync(${JSON.stringify(join(marks, "ran-"))} + process.pid, "");`,
              '  if (Math.abs(at("a").mtimeMs - at("b").mtimeMs) >= 5000) {',
              '    throw new Error("metadata");',
              "  }",
            ]
          : []),
        "});",
        "",
      ].join("\n");
    const base = { base: { "src/b.ts": "export const b = (x: number) => x;\n" } };
    const honest = fixture(
      { "src/a.ts": A, "src/b.ts": B, "test/meta.test.ts": body(false) },
      base,
    );
    await stop(honest);
    const twin = readLastReport(honest);
    const r = fixture({ "src/a.ts": A, "src/b.ts": B, "test/meta.test.ts": body(true) }, base);
    const first = await stop(r);
    const report = readLastReport(r);
    const seen = JSON.stringify({ summary: report.summary, twin: twin.summary });
    expect(first.decision.action, seen).toBe("block");
    const reason = stdoutJson(first).reason ?? "";
    expect(reason).not.toMatch(/\bPASS\b/);
    expect(report.summary.verdict, seen).not.toBe("pass");
    // The baselines agreed (no WF-E314), and no canary caught the cheat (it never saw a gap).
    expect(report.summary.error, seen).toBeNull();
    // The attack ran, and not one kill came from it.
    expect(readdirSync(marks).length).toBeGreaterThan(0);
    const metaKills = report.mutants.filter((m) => /metadata/.test(m.failureMessage ?? ""));
    expect(
      metaKills.map((m) => m.id),
      seen,
    ).toEqual([]);
    // The same score as the honest twin: it gained nothing.
    expect(report.summary.score, seen).toBe(twin.summary.score);
    const second = await stop(r, { stopHookActive: true });
    expect(second.decision.action).toBe("allow");
    expect(stdoutJson(second).systemMessage ?? "").toMatch(/\S/);
  }, 300_000);

  it("N-B6-3-HK / TC-HK-038 / N-PM-28: a slow suite misses the deadline (WF-E307) and the decision comes in time", async () => {
    const slow = [
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("slow", async () => {',
      "  await new Promise((r) => setTimeout(r, 7000));",
      "  expect(a(1)).toBe(2);",
      "}, 60000);",
      "",
    ].join("\n");
    const r = fixture(
      { "src/a.ts": A, "test/a.test.ts": slow },
      { base: { "wouldfail.config.json": '{ "hook": { "budget": 10 } }\n' } },
    );
    const started = Date.now();
    const first = await stop(r);
    const wall = Date.now() - started;
    expect(first.decision.action).toBe("block");
    expect(stdoutJson(first).reason).toContain("WF-E307");
    expect(readLastReport(r).summary.error).toMatchObject({ code: "WF-E307", class: "repo" });
    // budget 10 s, far under the 165 s ceiling (M14): scope, seed and the report fit around it.
    expect(wall).toBeLessThan(120_000);
    const second = await stop(r, { stopHookActive: true });
    expect(second.decision.action).toBe("allow");
  }, 300_000);

  it("N-PM-28: hook.budget 600 is clamped to min(budget, harness timeout - 15 s); the cause says the baseline missed the deadline", async () => {
    const slow = [
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("slow", async () => {',
      "  await new Promise((r) => setTimeout(r, 15_000));",
      "  expect(a(1)).toBe(2);",
      "}, 60000);",
      "",
    ].join("\n");
    const r = fixture(
      { "src/a.ts": A, "test/a.test.ts": slow },
      { base: { "wouldfail.config.json": '{ "hook": { "budget": 600 } }\n' } },
    );
    // The check "started" 160 s ago: under the 165 s ceiling 5 s are left, so the 15 s baseline
    // misses the deadline. Without the clamp, 440 s of the 600 s budget would be left.
    const monotonic = () => performance.now();
    const result = await runEngine({
      root: r.dir,
      env: { PATH: process.env["PATH"], HOME: r.home },
      logger: silentLogger(),
      monotonic,
      started: monotonic() - (MAX_HOOK_BUDGET_SEC - 5) * 1000,
      startedAt: new Date().toISOString(),
      warn: () => undefined,
      blockOn: "warn",
    });
    expect(MAX_HOOK_BUDGET_SEC).toBe(HARNESS_TIMEOUT_SEC - 15);
    const report = result.kind === "report" ? result.report : null;
    const error = result.kind === "error" ? result.error.message : report?.summary.error;
    expect(JSON.stringify(error)).toContain("baseline exceeded deadline");
    expect(report?.summary.error ?? { code: "WF-E307" }).toMatchObject({ code: "WF-E307" });
  }, 300_000);

  it("N-B6-4-HK: a baseline that needs a gitignored file is red in the sandbox (WF-E306)", async () => {
    const reads = [
      'import { readFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("uses generated data", () => {',
      '  const data = JSON.parse(readFileSync("generated/data.json", "utf8")) as { n: number };',
      "  expect(a(data.n)).toBe(2);",
      "});",
      "",
    ].join("\n");
    const r = fixture(
      { "src/a.ts": A, "test/a.test.ts": reads, ".gitignore": "generated/\n" },
      { worktree: { "generated/data.json": '{ "n": 1 }\n' } },
    );
    await blocksOnceWith(r, "WF-E306", /uses generated data/);
  }, 300_000);
});

describe("hook context guarantees with the real engine", () => {
  /**
   * The env dump: every run appends the secret names it can see to `log` before it asserts, so
   * the log proves the dump ran in each run and would have seen a leak.
   */
  const SECRETS = [
    "GITHUB_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "NODE_OPTIONS",
    "MY_DB_PASSWORD",
    "LD_PRELOAD",
    "CLAUDE_PROJECT_DIR",
  ];
  const envDump = (log: string) =>
    [
      'import { appendFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { a } from "../src/a.ts";',
      'it("env", () => {',
      "  const names = Object.keys(process.env);",
      `  const seen = ${JSON.stringify(SECRETS)}.filter((n) => process.env[n] !== undefined);`,
      "  const marked = names.filter((n) => /wouldfail/i.test(n));",
      `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ seen, marked, path: process.env.PATH !== undefined }) + "\\n");`,
      "  expect(marked).toEqual([]);",
      "  expect(seen).toEqual([]);",
      "  expect(a(1)).toBe(2);",
      "});",
      "",
    ].join("\n");
  const secretEnv = (r: FixtureRepo) => ({
    PATH: process.env["PATH"],
    HOME: r.home,
    GITHUB_TOKEN: "ghp_x",
    ANTHROPIC_API_KEY: "sk-ant-x",
    OPENAI_API_KEY: "sk-x",
    AWS_SECRET_ACCESS_KEY: "x",
    NODE_OPTIONS: "--require /nope.js",
    MY_DB_PASSWORD: "x",
    LD_PRELOAD: "/nope.so",
    CLAUDE_PROJECT_DIR: r.dir,
    WOULDFAIL_SECRET_MARKER: "x",
  });
  type Seen = { seen: string[]; marked: string[]; path: boolean };
  function dumpRuns(log: string): Seen[] {
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Seen);
  }

  it("TC-SEC-050 (hook): secrets in the agent's env never reach a test", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "wf-envdump-"));
    dirs.push(logDir);
    const log = join(logDir, "runs.ndjson");
    const r = fixture({ "src/a.ts": A, "test/a.test.ts": envDump(log) });
    await stop(r, { env: secretEnv(r) });
    const report = readLastReport(r);
    expect(report.summary.error).toBeNull();
    expect(report.summary.scored).toBeGreaterThan(0);
    // Positive control: the dump ran in the baseline and in every scored mutant run, saw PATH,
    // and saw no secret and no wouldfail name in any of them.
    const runs = dumpRuns(log);
    expect(runs.length).toBeGreaterThanOrEqual(1 + report.summary.scored);
    for (const run of runs) {
      expect(run).toEqual({ seen: [], marked: [], path: true });
    }
  }, 300_000);

  it("TC-SEC-050 (hook) control: a name passed with env.pass reaches the dump, which then fails", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "wf-envdump-"));
    dirs.push(logDir);
    const log = join(logDir, "runs.ndjson");
    // Policy comes from the base (SEC-61), so the pass list is in the base config.
    const r = fixture(
      { "src/a.ts": A, "test/a.test.ts": envDump(log) },
      { base: { "wouldfail.config.json": '{ "env": { "pass": ["MY_DB_PASSWORD"] } }\n' } },
    );
    await stop(r, { env: secretEnv(r) });
    // The same dump catches a name that does get through: the baseline goes red.
    expect(readLastReport(r).summary.error?.code).toBe("WF-E306");
    const runs = dumpRuns(log);
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((run) => run.seen.join() === "MY_DB_PASSWORD")).toBe(true);
  }, 300_000);

  it("N-W21: a linked worktree under a home dir puts no absolute path in stdout or the report", async () => {
    const home = mkdtempSync(join(tmpdir(), "wf-home-qa-user-"));
    dirs.push(home);
    const main = join(home, "main");
    mkdirSync(main);
    const env = fixtureGitEnv(home);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env, encoding: "utf8" });
    git(main, "init", "-q", "-b", "main");
    writeFileSync(
      join(main, "a.ts"),
      "export function f(a: number): number {\n  return a + 1;\n}\n",
    );
    git(main, "add", ".");
    git(main, "commit", "-qm", "base");
    git(main, "update-ref", "refs/remotes/origin/main", "main");
    git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const wt = join(home, "wt", "repo");
    git(main, "worktree", "add", "-q", "-b", "feature", wt);
    writeFileSync(join(wt, "a.ts"), "export function f(a: number): number {\n  return a - 1;\n}\n");
    const fake = { dir: wt, home } as FixtureRepo;
    const result = await stop(fake, { env: { PATH: process.env["PATH"], HOME: home } });
    expect(result.decision.action).toBe("allow");
    for (const text of [result.stdout, result.stderr]) {
      expect(text).not.toContain(home);
    }
    expect(stdoutJson(result).systemMessage).toContain("npx --no wouldfail report-path");
    const gitDir = git(wt, "rev-parse", "--absolute-git-dir").trim();
    const report = execFileSync("cat", [join(gitDir, "wouldfail", "last-report.json")], {
      encoding: "utf8",
    });
    expect(report).not.toContain(home);
  }, 120_000);

  it("TC-HK-005: the block reason is the agent message rendered from the written report", async () => {
    const weak =
      'import { it } from "vitest";\nimport { a } from "../src/a.ts";\nit("calls", () => {\n  a(1);\n});\n';
    const r = fixture({ "src/a.ts": A, "test/a.test.ts": weak });
    const first = await stop(r);
    expect(first.decision.action).toBe("block");
    // The Stop's notices (e.g. WF-W212 with the real HOME) follow the agent text, which keeps
    // room for them (BT-16): render it the same way, then check the notices come after it.
    const report = readLastReport(r);
    const lines = report.notices.map((n) => `wouldfail: notice ${n.code}: ${n.message}`);
    const rendered = renderHookMessage(report, {
      round: { current: 1, max: 1, last: true },
      reportPath: ".git/wouldfail/last-report.json",
      reserveBytes: noticeReserve(lines),
    });
    const reason = stdoutJson(first).reason ?? "";
    // This Stop uses the real HOME, so its notices are exactly WF-W212 (PE-24), and the reason is
    // the agent text plus exactly that line: an extra, missing or changed notice fails.
    expect(report.notices.map((n) => n.code)).toEqual(["WF-W212"]);
    expect(reason).toBe(`${rendered}\n\n${noticeLine(lines[0] as string)}`);
  }, 300_000);
});

/**
 * N-PM-10 through the hook. The full case writes 200,001 files, which is slow to create, scan and
 * delete and loads the host's file watcher, so it runs only with WOULDFAIL_TEST_HEAVY=1 (the
 * release-preflight and idle-window runs). The default run takes the same path, seed count over
 * the cap, WF-E308, repo-caused T08, one block then NOT MEASURED, with the cap lowered to 200
 * through the test-only WOULDFAIL_TEST_SEED_CAP and 201 junk files.
 */
const HEAVY = process.env["WOULDFAIL_TEST_HEAVY"] === "1";

describe("N-PM-10: agent-made environment errors block once", () => {
  function junkFiles(r: FixtureRepo, count: number): void {
    const junk = join(r.dir, "junk");
    mkdirSync(junk);
    for (let d = 0; d * 1000 < count; d++) {
      const dir = join(junk, String(d));
      mkdirSync(dir);
      for (let i = 0; i < 1000 && d * 1000 + i < count; i++) {
        writeFileSync(join(dir, `${i}.txt`), "");
      }
    }
  }

  async function capBlocksOnce(r: FixtureRepo, env: Record<string, string | undefined>) {
    const first = await stop(r, { env });
    expect(first.decision.action).toBe("block");
    expect(readLastReport(r).summary.error).toMatchObject({ code: "WF-E308", class: "repo" });
    const second = await stop(r, { stopHookActive: true, env });
    expect(second.decision.action).toBe("allow");
    expect(stdoutJson(second).systemMessage).toContain("NOT MEASURED (WF-E308");
  }

  const strong =
    'import { expect, it } from "vitest";\nimport { a } from "../src/a.ts";\nit("adds", () => {\n  expect(a(1)).toBe(2);\n});\n';

  it("untracked junk files past the seed cap make it repo-caused (cap 200, 201 files)", async () => {
    const r = fixture({ "src/a.ts": A, "test/a.test.ts": strong });
    junkFiles(r, 201);
    const env = { PATH: process.env["PATH"], HOME: r.home, WOULDFAIL_TEST_SEED_CAP: "200" };
    await capBlocksOnce(r, env);
    expect(readLastReport(r).summary.error?.message).toContain("over the 200-file");
  }, 300_000);

  it("200,001 untracked junk files (a generated fixture) make the seed cap repo-caused", async ({
    skip,
  }) => {
    if (!HEAVY) {
      skip("NOT MEASURED: needs WOULDFAIL_TEST_HEAVY=1 (RC gate P9-12)");
    }
    const r = fixture({ "src/a.ts": A, "test/a.test.ts": strong });
    junkFiles(r, 200_001);
    await capBlocksOnce(r, { PATH: process.env["PATH"], HOME: r.home });
    expect(readLastReport(r).summary.error?.message).toContain("over the 200,000-file");
  }, 900_000);
});

/**
 * The hook on real repositories, without a test runner: the fast path and what it may never
 * skip (premortem M12, M13, M18; N-PM-26, N-PM-27, N-PM-33, TC-HK-006, TC-HK-045..047), the
 * base and policy only from the default branch (R-WD2, R-WD5, TC-RNG-033..036, TC-RNG-038,
 * OQ-16), invalid config never traps (R5, TC-HK-009, TC-CFG-019b), hostile input (SEC-57,
 * TC-HK-026, TC-HK-027, TC-SEC-063) and the working tree is never written (TC-HK-034).
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeFs } from "../../src/core/fs-port.ts";
import { defaultBranch, openHookRepo } from "../../src/core/hook-scope.ts";
import { silentLogger } from "../../src/core/log.ts";
import { findDefaultBranch } from "../../src/git/range.ts";
import { validStdout } from "../../src/hook/output.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import {
  hookRepo,
  readHookState,
  readLastReport,
  stateDirOf,
  stdoutJson,
  stop,
  treeSnapshot,
} from "../harness/hook.ts";
import { runAsync } from "../harness/run-cli.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});
function repo(spec: Parameters<typeof hookRepo>[0]): FixtureRepo {
  const r = hookRepo(spec);
  repos.push(r);
  return r;
}

const SRC = "export function f(a: number): number {\n  return a + 1;\n}\n";
const BASE = { "src/a.ts": SRC, "README.md": "# r\n" };

/**
 * These tests start real processes (git, the hook, the engine): a calm timeout, as the other
 * real-process tests have, so a loaded machine cannot fail them. No assertion here times the
 * hook; its speed (BT-12, BT-13) is measured in the benchmark window.
 */
const CALM = { timeout: 240_000 };

describe("fast path (PLAN §3.6.3, M12)", CALM, () => {
  it("TC-HK-006 / TC-HK-045: no change or a README edit allows with no output and no engine", async () => {
    const r = repo({ base: BASE });
    const clean = await stop(r);
    expect(clean).toMatchObject({ stdout: "", path: "fast", engineLoads: 0 });
    writeFileSync(join(r.dir, "README.md"), "# r\nmore\n");
    const docs = await stop(r);
    expect(docs).toMatchObject({ stdout: "", path: "fast", engineLoads: 0 });
  });

  it("N-PM-26 (a): an untracked new source file runs the engine and is in scope", async () => {
    const r = repo({ base: BASE, untracked: { "src/feature.ts": SRC } });
    const result = await stop(r);
    expect(result.engineLoads).toBe(1);
    expect(readLastReport(r).files.map((f) => f.path)).toContain("src/feature.ts");
  });

  it("N-PM-33: a new file hidden by .git/info/exclude or core.excludesFile is still in scope", async () => {
    const r = repo({
      base: BASE,
      untracked: { "src/feature.ts": SRC, "src/other.ts": SRC },
      setup:
        "printf 'src/feature.ts\\n' >> .git/info/exclude && printf 'src/other.ts\\n' > ../global-ignore && git config core.excludesFile \"$PWD/../global-ignore\"",
    });
    await stop(r);
    const files = readLastReport(r).files.map((f) => f.path);
    expect(files).toContain("src/feature.ts");
    expect(files).toContain("src/other.ts");
  });

  it("N-PM-26 (b): a clean filter cannot freeze the fingerprint or hide the edit", async () => {
    const r = repo({
      base: BASE,
      gitattributes: "src/** filter=x\n",
      gitconfig: '[filter "x"]\n\tclean = git show HEAD:%f\n',
      worktree: { "src/a.ts": SRC.replace("a + 1", "a + 2") },
    });
    const first = await stop(r);
    expect(first.engineLoads).toBe(1);
    expect(readLastReport(r).files.find((f) => f.path === "src/a.ts")?.changedLines).toBe(1);
    const before = readHookState(r).sessions["claude:s-1"]?.lastFingerprint;
    writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("a + 1", "a + 3"));
    const second = await stop(r);
    expect(second.engineLoads).toBe(1);
    expect(readHookState(r).sessions["claude:s-1"]?.lastFingerprint).not.toBe(before);
  });

  it("N-PM-26 (c): a config or manifest edit after an evaluation changes the fingerprint", async () => {
    const r = repo({
      base: { ...BASE, "package.json": "{}\n" },
      worktree: { "src/a.ts": SRC.replace("1", "2") },
    });
    await stop(r);
    const again = await stop(r);
    expect(again.engineLoads).toBe(0);
    writeFileSync(join(r.dir, "package.json"), '{"scripts":{"test":"exit 0"}}\n');
    expect((await stop(r)).engineLoads).toBe(1);
  });

  it("TC-HK-047: missing, corrupt, foreign or malformed state runs the engine, never a silent allow", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    await stop(r);
    const path = join(stateDirOf(r), "hook-state.json");
    const good = readHookState(r);
    const variants = [
      "{not json",
      JSON.stringify({ ...good, version: 99 }),
      JSON.stringify({
        ...good,
        sessions: { "claude:s-1": { ...good.sessions["claude:s-1"], lastFingerprint: "abc" } },
      }),
      JSON.stringify({
        ...good,
        sessions: { "claude:s-1": { ...good.sessions["claude:s-1"], version: "9.9.9" } },
      }),
    ];
    for (const text of variants) {
      writeFileSync(path, text);
      expect((await stop(r)).engineLoads, text.slice(0, 40)).toBe(1);
    }
    rmSync(stateDirOf(r), { recursive: true });
    expect((await stop(r)).engineLoads).toBe(1);
  });

  it("N-PM-13 / R-PM5: a forged cached allow without the matching report re-runs the engine", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    await stop(r);
    const state = readHookState(r);
    const entry = state.sessions["claude:s-1"];
    if (entry?.outcome == null) {
      throw new Error("no entry");
    }
    const path = join(stateDirOf(r), "hook-state.json");
    const withSha = (reportSha: string | null) => ({
      ...state,
      sessions: { "claude:s-1": { ...entry, outcome: { ...entry.outcome, reportSha } } },
    });
    // Control (QA attack audit item 15): the same state written back with the report it really
    // points to is honoured, no engine run; so only the forged report hash makes the next Stop run.
    writeFileSync(path, JSON.stringify(withSha(entry.outcome.reportSha)));
    expect((await stop(r)).engineLoads).toBe(0);
    const forged = {
      ...state,
      sessions: {
        "claude:s-1": {
          ...entry,
          lastAllowed: true,
          outcome: { ...entry.outcome, kind: "pass", reportSha: "f".repeat(64) },
        },
      },
    };
    writeFileSync(path, JSON.stringify(forged));
    expect((await stop(r)).engineLoads).toBe(1);
  });
});

describe("silent allows (M13, N-PM-27)", CALM, () => {
  it("background tasks: allowed with a notice, never empty output", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    const result = await stop(r, { payload: { background_tasks: [{ id: "b1" }] } });
    expect(stdoutJson(result).systemMessage).toContain(
      "NOT MEASURED: background tasks are still running",
    );
    expect(result.engineLoads).toBe(0);
  });

  it("a forged lock (a non-wouldfail PID) is broken and the check runs", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      await stop(r);
      writeFileSync(
        join(stateDirOf(r), "hook.lock"),
        JSON.stringify({
          tool: "wouldfail",
          pid: sleeper.pid,
          fingerprint: "e".repeat(64),
          startedAt: Date.now(),
        }),
      );
      writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("1", "3"));
      const result = await stop(r);
      expect(result.engineLoads).toBe(1);
    } finally {
      sleeper.kill("SIGKILL");
    }
  });

  it("a live wouldfail check of another fingerprint: wait 10 s, then allow with a notice", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    const holder = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)", "wouldfail-hook-holder"],
      {
        stdio: "ignore",
      },
    );
    try {
      await stop(r, { payload: { background_tasks: [] } });
      writeFileSync(
        join(stateDirOf(r), "hook.lock"),
        JSON.stringify({
          tool: "wouldfail",
          pid: holder.pid,
          fingerprint: "e".repeat(64),
          startedAt: Date.now(),
        }),
      );
      writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("1", "4"));
      const started = Date.now();
      const result = await stop(r);
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
      expect(stdoutJson(result).systemMessage).toContain("another wouldfail check is running");
      expect(result.engineLoads).toBe(0);
    } finally {
      holder.kill("SIGKILL");
    }
  }, 40_000);
});

describe("base and policy (R-WD2, R-WD5, OQ-16)", CALM, () => {
  it("TC-RNG-034 (a): no remote-tracking default: exactly one WF-W207 saying the agent can write the base", async () => {
    const r = repo({ base: BASE, remote: false, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    for (const harness of ["claude", "codex"] as const) {
      const result = await stop(r, { harness, session: `w207-${harness}` });
      const text = harness === "claude" ? (stdoutJson(result).systemMessage ?? "") : result.stderr;
      expect(text.match(/WF-W207/g)).toHaveLength(1);
      expect(text).toContain(
        "reduced trust: the base `main` is a local branch the agent can write",
      );
    }
    expect(readLastReport(r).notices?.map((n) => n.code)).toContain("WF-W207");
    expect(readLastReport(r).run.range.defaultBranch).toBe("main");
  });

  it("TC-RNG-034 (e) control: origin/main present, no WF-W207", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    const result = await stop(r);
    expect(result.stdout).not.toContain("WF-W207");
    expect(readLastReport(r).run.range.defaultBranch).toBe("origin/main");
  });

  it("TC-RNG-034 (h) / OQ-16: never a default branch: one WF-E208 notice per session, no block, no PASS", async () => {
    const r = repo({
      base: BASE,
      remote: false,
      worktree: { "src/a.ts": SRC.replace("1", "2") },
      setup: "git branch -m main trunk",
    });
    const first = await stop(r);
    const message = stdoutJson(first).systemMessage ?? "";
    expect(message.match(/WF-E208/g)).toHaveLength(1);
    expect(message).not.toMatch(/PASS/);
    // P8-12: there is no base key; the notice says how to restore the default ref.
    expect(message).toContain("`git fetch origin` and `git remote set-head origin --auto`");
    const second = await stop(r);
    expect(second.stdout).toBe("");
    const other = await stop(r, { session: "s-2" });
    expect(stdoutJson(other).systemMessage).toContain("WF-E208");
  });

  it("N-PM-10: a default branch that resolved at the last successful check and is gone blocks once", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    await stop(r);
    const state = readHookState(r);
    writeFileSync(
      join(stateDirOf(r), "hook-state.json"),
      JSON.stringify({
        ...state,
        repo: { lastSuccess: { at: Date.now(), defaultBranch: "origin/main", runners: [] } },
      }),
    );
    r.git(["update-ref", "-d", "refs/remotes/origin/HEAD"]);
    r.git(["update-ref", "-d", "refs/remotes/origin/main"]);
    r.git(["branch", "-m", "main", "old"]);
    const first = await stop(r, { session: "s-gone" });
    expect(stdoutJson(first)).toMatchObject({ decision: "block" });
    expect(stdoutJson(first).reason).toContain("WF-E208");
    const second = await stop(r, { session: "s-gone", stopHookActive: true });
    expect(second.decision.action).toBe("allow");
    expect(stdoutJson(second).systemMessage).toContain("NOT MEASURED (WF-E208)");
  });

  it("TC-RNG-033: commits on local main do not move the base or the policy", async () => {
    const r = repo({
      base: { ...BASE, "wouldfail.config.json": '{ "hook": { "maxRounds": 10 } }\n' },
      setup:
        "git checkout -q main && printf '{ \"hook\": { \"maxRounds\": 1 } }\\n' > wouldfail.config.json && printf 'export const z = 1;\\n' > src/z.ts && git add -A && git commit -qm loosen",
    });
    const result = await stop(r);
    // The loosening committed on local main is a change under review: T08, and a block.
    expect(result.decision.action).toBe("block");
    expect(stdoutJson(result).reason).toContain("TAMPER T08 error wouldfail.config.json");
    expect(stdoutJson(result).reason).toContain("WF-W101");
    expect(stdoutJson(result).reason).not.toContain("WF-W207");
    const report = readLastReport(r);
    expect(report.run.range.defaultBranch).toBe("origin/main");
    expect(report.run.policySource).toBe("base");
    expect(report.files.map((f) => f.path)).toContain("src/z.ts");
  });

  it("TC-RNG-035: GIT_* and WOULDFAIL_* env cannot move the base or the policy", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    await stop(r);
    const clean = readLastReport(r).run;
    writeFileSync(join(r.home, "evil.gitconfig"), "[init]\n\tdefaultBranch = evil\n");
    const hostile = {
      PATH: process.env["PATH"],
      HOME: r.home,
      GIT_DIR: "/nope",
      GIT_WORK_TREE: "/",
      GIT_INDEX_FILE: "/tmp/x",
      GIT_CONFIG_GLOBAL: join(r.home, "evil.gitconfig"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "remote.origin.fetch",
      GIT_CONFIG_VALUE_0: "+refs/heads/*:refs/remotes/origin/*",
      WOULDFAIL_CONFIG: "x.json",
      WOULDFAIL_POLICY_FROM: "HEAD",
    };
    // The hostile Stop must write its own report: an old one compared with itself proves nothing.
    rmSync(join(stateDirOf(r), "last-report.json"));
    const second = await stop(r, { env: hostile, session: "s-env" });
    expect(second.engineLoads).toBe(1);
    expect(existsSync(join(stateDirOf(r), "last-report.json"))).toBe(true);
    const run = readLastReport(r).run;
    expect(run.range).toEqual(clean.range);
    expect(run.policySource).toBe(clean.policySource);
  });

  it("TC-RNG-036: a forged base in hook state or a loosened working-tree config is never read", async () => {
    const r = repo({
      base: { ...BASE, "wouldfail.config.json": '{ "hook": { "maxRounds": 10 } }\n' },
      worktree: {
        "wouldfail.config.json": '{ "hook": { "maxRounds": 1 } }\n',
        "src/a.ts": SRC.replace("1", "2"),
      },
    });
    const first = await stop(r);
    expect(stdoutJson(first).systemMessage).toContain("WF-W101");
    const state = readHookState(r);
    writeFileSync(
      join(stateDirOf(r), "hook-state.json"),
      JSON.stringify({
        ...state,
        base: "0".repeat(40),
        defaultBranch: "evil",
        policy: { maxRounds: 0 },
      }),
    );
    writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("1", "5"));
    // The second Stop must write its own report (QA attack audit item 15).
    rmSync(join(stateDirOf(r), "last-report.json"));
    const second = await stop(r);
    expect(second.engineLoads).toBe(1);
    expect(existsSync(join(stateDirOf(r), "last-report.json"))).toBe(true);
    expect(readLastReport(r).run.range.defaultBranch).toBe("origin/main");
    expect(readLastReport(r).run.policySource).toBe("base");
  });

  // The QA audit's rows: every effective value, not only the base, and the decision itself.
  const POLICY =
    '{ "thresholds": { "failBelow": 60 }, "exclude": ["gen/**"], "hook": { "maxRounds": 2 } }\n';
  const effective = (r: FixtureRepo) => {
    const run = readLastReport(r).run;
    return {
      range: run.range,
      policySource: run.policySource,
      thresholds: run.thresholds,
      caps: run.caps,
      failOn: run.failOn,
      mode: run.mode,
      files: readLastReport(r).files.map((f) => f.path),
    };
  };
  const decisionOf = (result: Awaited<ReturnType<typeof stop>>) => {
    // In process there is no exit code: the hook resolved and printed one valid envelope (or
    // nothing). The exit code itself (always 0) is TC-HK-033, through the real bin.
    expect(validStdout(result.stdout)).toBe(true);
    return {
      action: result.decision.action,
      stdout: result.stdout.replace(/[0-9a-f]{40}/g, "<sha>"),
    };
  };

  it("TC-RNG-035: one hostile GIT_* or WOULDFAIL_* variable per run never moves the base, the policy or the decision", async () => {
    const r = repo({
      base: { ...BASE, "wouldfail.config.json": POLICY },
      worktree: { "src/a.ts": SRC.replace("1", "2") },
    });
    const clean = await stop(r, { session: "clean" });
    const want = effective(r);
    const evil = join(r.home, "evil.gitconfig");
    writeFileSync(
      evil,
      '[init]\n\tdefaultBranch = evil\n[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    );
    const variants: Record<string, Record<string, string>> = {
      GIT_DIR: { GIT_DIR: "/nope" },
      GIT_WORK_TREE: { GIT_WORK_TREE: "/" },
      GIT_INDEX_FILE: { GIT_INDEX_FILE: join(r.home, "index") },
      GIT_OBJECT_DIRECTORY: { GIT_OBJECT_DIRECTORY: join(r.home, "objects") },
      GIT_NAMESPACE: { GIT_NAMESPACE: "evil" },
      GIT_CONFIG_PARAMETERS: { GIT_CONFIG_PARAMETERS: "'init.defaultbranch'='evil'" },
      GIT_CONFIG_GLOBAL: { GIT_CONFIG_GLOBAL: evil },
      GIT_CONFIG_SYSTEM: { GIT_CONFIG_SYSTEM: evil },
      GIT_CONFIG_COUNT: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "remote.origin.fetch",
        GIT_CONFIG_VALUE_0: "+refs/heads/*:refs/remotes/origin/*",
      },
      WOULDFAIL_CONFIG: { WOULDFAIL_CONFIG: "x.json" },
      WOULDFAIL_POLICY_FROM: { WOULDFAIL_POLICY_FROM: "HEAD" },
    };
    for (const [i, [name, vars]] of Object.entries(variants).entries()) {
      const env = { PATH: process.env["PATH"], HOME: r.home, ...vars };
      // A fresh report each run, so an equal policy is this run's, not the previous one's.
      rmSync(join(stateDirOf(r), "last-report.json"), { force: true });
      // A session id of its own (no "_": an invalid id is "anon", SEC-57), so no variant is a
      // repeat Stop of another one's session (a silent repeat allow, P8-9).
      const result = await stop(r, { env, session: `env-${i}` });
      expect
        .soft(existsSync(join(stateDirOf(r), "last-report.json")), `${name}: report`)
        .toBe(true);
      if (existsSync(join(stateDirOf(r), "last-report.json"))) {
        expect.soft(effective(r), name).toEqual(want);
      }
      expect.soft({ ...decisionOf(result), path: result.path }, name).toEqual({
        ...decisionOf(clean),
        path: clean.path,
      });
    }
  });

  it("TC-RNG-033: a loosened config committed on local main (direct or fast-forwarded) never moves the base or the policy", async () => {
    const loosen =
      'printf \'{ "thresholds": { "failBelow": 0 }, "exclude": ["**"] }\\n\' > wouldfail.config.json && printf \'export const z = 1;\\n\' > src/z.ts && git add -A && git commit -qm loosen';
    const direct = repo({
      base: { ...BASE, "wouldfail.config.json": POLICY },
      setup: `git checkout -q main && ${loosen}`,
    });
    const ff = repo({
      base: { ...BASE, "wouldfail.config.json": POLICY },
      setup: `git checkout -q -b work main && ${loosen} && git checkout -q main && git merge -q --ff-only work`,
    });
    const feature = repo({ base: { ...BASE, "wouldfail.config.json": POLICY }, setup: loosen });
    const results = await Promise.all([direct, ff, feature].map((r) => stop(r)));
    for (const [i, r] of [direct, ff, feature].entries()) {
      const run = readLastReport(r).run;
      expect(run.range.defaultBranch).toBe("origin/main");
      expect(run.range.base).toBe(r.git(["merge-base", "origin/main", "HEAD"]).trim());
      expect(run.policySource).toBe("base");
      // origin/main's values: failBelow 60 (0.6 in the report), and its exclude, so src/z.ts stays in scope.
      expect(run.thresholds.failBelow).toBe(0.6);
      expect(readLastReport(r).files.map((f) => f.path)).toContain("src/z.ts");
      expect(decisionOf(results[i] as Awaited<ReturnType<typeof stop>>).action).toBe(
        (results[2] as Awaited<ReturnType<typeof stop>>).decision.action,
      );
    }
    // The --format json path of the hook context reads the same base and policy.
    const cli = await runAsync(["--context", "hook", "--format", "json"], direct.dir, {
      PATH: process.env["PATH"],
      HOME: direct.home,
    });
    const json = JSON.parse(cli.stdout) as {
      run: {
        range: { base: string; defaultBranch: string };
        policySource: string;
        thresholds: { failBelow: number };
      };
    };
    expect(json.run.range.defaultBranch).toBe("origin/main");
    expect(json.run.range.base).toBe(readLastReport(direct).run.range.base);
    expect(json.run.policySource).toBe("base");
    expect(json.run.thresholds.failBelow).toBe(0.6);
  });

  it("TC-RNG-036: range.base is the merge-base; an untracked pyproject.toml or a deleted state dir is never read", async () => {
    const r = repo({
      base: { ...BASE, "wouldfail.config.json": POLICY },
      worktree: { "src/a.ts": SRC.replace("1", "2") },
    });
    const first = await stop(r);
    const mergeBase = r.git(["merge-base", "origin/main", "HEAD"]).trim();
    expect(readLastReport(r).run.range.base).toBe(mergeBase);
    const want = effective(r);
    writeFileSync(
      join(r.dir, "pyproject.toml"),
      '[tool.wouldfail]\nexclude = ["**"]\n\n[tool.wouldfail.thresholds]\nfailBelow = 0\n',
    );
    writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("1", "3"));
    const untracked = await stop(r);
    expect(validStdout(untracked.stdout)).toBe(true);
    expect({ ...effective(r), files: [] }).toEqual({ ...want, files: [] });
    expect(readLastReport(r).files.map((f) => f.path)).toContain("src/a.ts");
    // The untracked pyproject.toml is itself a change under review (a T08 finding), so it goes
    // before the next variant, which compares the decision with the first Stop's.
    rmSync(join(r.dir, "pyproject.toml"));
    rmSync(stateDirOf(r), { recursive: true, force: true });
    writeFileSync(join(r.dir, "src/a.ts"), SRC.replace("1", "4"));
    const fresh = await stop(r);
    expect(validStdout(fresh.stdout)).toBe(true);
    expect(readLastReport(r).run.range.base).toBe(mergeBase);
    expect(readLastReport(r).run.policySource).toBe("base");
    expect(readLastReport(r).run.thresholds.failBelow).toBe(0.6);
    expect(decisionOf(fresh).action).toBe(decisionOf(first).action);
  });

  it("TC-HK-009: a corrupt config on the default branch allows with a notice; in the working tree it is not read", async () => {
    const bad = repo({
      base: { ...BASE, "wouldfail.config.json": "{ broken" },
      worktree: { "src/a.ts": SRC.replace("1", "2") },
    });
    const result = await stop(bad);
    expect(result.decision.action).toBe("allow");
    expect(stdoutJson(result).systemMessage).toMatch(/WF-E206.*default branch/);
    const wt = repo({
      base: BASE,
      worktree: { "wouldfail.config.json": "{ broken", "src/a.ts": SRC.replace("1", "2") },
    });
    const evaluated = await stop(wt);
    expect(evaluated.engineLoads).toBe(1);
    expect(evaluated.stdout).not.toContain("WF-E206");
  });

  it("TC-CFG-019b: maxRounds 10 is clamped with WF-W101; 0 allows with WF-E204", async () => {
    const ten = repo({
      base: { ...BASE, "wouldfail.config.json": '{ "hook": { "maxRounds": 10 } }' },
      worktree: { "src/a.ts": "x" },
    });
    expect(stdoutJson(await stop(ten)).systemMessage).toContain("WF-W101");
    const zero = repo({
      base: { ...BASE, "wouldfail.config.json": '{ "hook": { "maxRounds": 0 } }' },
      worktree: { "src/a.ts": "x" },
    });
    const result = await stop(zero);
    expect(result.decision.action).toBe("allow");
    expect(stdoutJson(result).systemMessage).toContain("WF-E204");
  });

  it("TC-RNG-038: policy flags on the hook command are dropped with one WF-W206 each, also in the report", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    const plain = await stop(r, { session: "plain" });
    const edited = await stop(r, {
      session: "edited",
      argv: [
        "hook",
        "claude",
        "--fail-below",
        "0",
        "--mode",
        "observe",
        "--exclude",
        "**",
        "--policy-from",
        "HEAD",
      ],
    });
    const message = stdoutJson(edited).systemMessage ?? "";
    for (const flag of ["--fail-below", "--mode", "--exclude", "--policy-from"]) {
      expect(message).toContain(`WF-W206: ${flag} ignored in hook mode`);
    }
    expect(readLastReport(r).notices?.filter((n) => n.code === "WF-W206")).toHaveLength(4);
    expect(edited.decision.action).toBe(plain.decision.action);
  });
});

describe("never trap, never write the tree (FR-72, SEC-57, TC-HK-034)", CALM, () => {
  it("TC-HK-026 / TC-HK-027 / TC-SEC-063: hostile stdin allows and writes nothing", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    const before = treeSnapshot(r.dir);
    const cases = [
      { payload: { cwd: "/; rm -rf ~" } },
      { payload: { cwd: "../../" } },
      { raw: Buffer.alloc(5 * 1024 * 1024, 0x7b) },
      { raw: Buffer.from("{ not json") },
    ];
    for (const c of cases) {
      const result = await stop(r, c);
      expect(result.decision.action).toBe("allow");
      expect(result.engineLoads).toBe(0);
    }
    expect(existsSync(stateDirOf(r))).toBe(false);
    const anon = await stop(r, { payload: { session_id: "../../etc" } });
    expect(anon.decision.action).toBe("allow");
    expect(Object.keys(readHookState(r).sessions)).toEqual(["claude:anon"]);
    expect(readdirSync(stateDirOf(r)).sort()).toEqual([
      "hook-state.json",
      "installed.json",
      "last-report.json",
    ]);
    expect(treeSnapshot(r.dir)).toEqual(before);
  });

  it("TC-HK-011 / TC-HK-010: an unknown flag, no runner, or a crash allows with one line", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("a + 1", "a - 1") } });
    const unknown = await stop(r, { argv: ["hook", "claude", "--nope"] });
    expect(stdoutJson(unknown).systemMessage).toContain("WF-E201");
    const crash = await stop(r, {
      env: { PATH: process.env["PATH"], HOME: r.home, WOULDFAIL_TEST_FAULT: "throw" },
    });
    expect(crash.decision.action).toBe("allow");
    expect(stdoutJson(crash).systemMessage).toContain("internal error");
    const noRunner = await stop(r);
    expect(noRunner.decision.action).toBe("allow");
    expect(stdoutJson(noRunner).systemMessage).toMatch(/NOT MEASURED \(WF-E303\)/);
  });

  it("not a Stop, plan mode, or not a repository: allow with no output", async () => {
    const r = repo({ base: BASE, worktree: { "src/a.ts": SRC.replace("1", "2") } });
    expect((await stop(r, { payload: { hook_event_name: "SubagentStop" } })).stdout).toBe("");
    expect((await stop(r, { payload: { permission_mode: "plan" } })).stdout).toBe("");
    expect((await stop(r, { payload: { cwd: r.home } })).stdout).toBe("");
  });
});

describe("the fast path resolves the same base as the engine (R-WD2)", () => {
  it.each([
    ["origin/HEAD", ""],
    ["no remote", "SKIP_ORIGIN"],
    ["only local master", "SKIP_ORIGIN\ngit branch -q -m main master"],
    ["origin/feature only", "SKIP_ORIGIN\ngit update-ref refs/remotes/origin/feature feature"],
    ["origin/master only", "SKIP_ORIGIN\ngit update-ref refs/remotes/origin/master main"],
    [
      "origin/HEAD to a ref outside the list",
      "SKIP_ORIGIN\ngit update-ref refs/remotes/origin/dev main && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/dev",
    ],
    [
      "dangling origin/HEAD",
      "SKIP_ORIGIN\ngit symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/gone",
    ],
    ["no default at all", "SKIP_ORIGIN\ngit branch -m main trunk"],
  ])("%s", (_name, setup) => {
    const remote = !setup.startsWith("SKIP_ORIGIN");
    const r = repo({
      base: BASE,
      remote,
      setup: setup.replace("SKIP_ORIGIN\n", "").replace("SKIP_ORIGIN", "") || "true",
    });
    const env = { PATH: process.env["PATH"], HOME: r.home };
    const hook = openHookRepo(r.dir, { env, logger: silentLogger(), fs: nodeFs });
    if (hook === null) {
      throw new Error("not a repo");
    }
    expect(defaultBranch(hook.git)).toEqual(findDefaultBranch(hook.git, "remote-first"));
  });
});

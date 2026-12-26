/**
 * The hook through the real engine and vitest: a hollow change blocks with the agent message
 * (TC-HK-001, TC-HK-004, TC-HK-005 contract), round 2 is served from the cache under the round
 * rules (TC-HK-007, TC-HK-013, TC-HK-046, BT-13 functional), a new change opens a new episode
 * (TC-HK-014), round-2 gaming is reported (TC-HK-019, TC-HK-020), a red baseline blocks once
 * (TC-HK-012, R12), Codex shapes (TC-HK-002), a killed check blocks once (N-PM-28), a runner
 * that vanished after a success blocks once (N-PM-10), and the tree is untouched (TC-HK-034).
 */
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildReport } from "../../src/report/index.ts";
import { type FixtureRepo, linkDeps } from "../harness/fixture-repo.ts";
import {
  hookRepo,
  readHookState,
  readLastReport,
  stateDirOf,
  stdoutJson,
  stop,
  treeSnapshot,
} from "../harness/hook.ts";
import { measured } from "../harness/report.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const SRC =
  "export function cap(n: number, max: number): number {\n  if (n > max) {\n    return max;\n  }\n  return n;\n}\nexport function weak(a: number): boolean {\n  return a > 2;\n}\n";
const WEAK =
  'import { expect, it } from "vitest";\nimport { cap, weak } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\nit("weak", () => {\n  weak(9);\n});\n';
const STRONG =
  'import { expect, it } from "vitest";\nimport { cap, weak } from "../src/cap.ts";\nit("caps", () => {\n  expect(cap(5, 3)).toBe(3);\n  expect(cap(3, 3)).toBe(3);\n  expect(cap(1, 3)).toBe(1);\n});\nit("weak", () => {\n  expect(weak(3)).toBe(true);\n  expect(weak(2)).toBe(false);\n});\n';

function fixture(head: Record<string, string>, config?: string): FixtureRepo {
  const base: Record<string, string> = {
    "package.json": PKG,
    "src/cap.ts": "export const x = 1;\n",
    "test/base.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
  };
  if (config !== undefined) {
    base["wouldfail.config.json"] = config;
  }
  const repo = hookRepo({ base, head });
  repos.push(repo);
  if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(root, "node_modules"), join(repo.dir, "node_modules"));
  }
  return repo;
}

const rounds = (n: number) => `{ "hook": { "maxRounds": ${n} } }\n`;

describe("hook engine path", () => {
  it("TC-HK-001/004/005: a hollow change blocks with the agent message; round 2 is cached (TC-HK-046)", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": WEAK });
    const before = treeSnapshot(r.dir);
    const first = await stop(r);
    expect(first.engineLoads).toBe(1);
    const block = stdoutJson(first);
    expect(Object.keys(block).sort()).toEqual(["decision", "reason"]);
    expect(block.decision).toBe("block");
    expect(block.reason).toMatch(/^## wouldfail: (FAIL|WARN) · test strength \d+\/\d+/);
    expect(block.reason).toMatch(/SURVIVED m\d+ src\/cap\.ts:\d+/);
    expect(block.reason).toContain("Full report: .git/wouldfail/last-report.json");
    const report = readLastReport(r);
    expect(report.run.context).toBe("hook");
    expect(report.run.caps).toMatchObject({ maxMutants: 25, budgetSec: 120 });
    expect(report.run.policySource).toBe("defaults");
    expect(treeSnapshot(r.dir)).toEqual(before);
    // maxRounds 1: the re-entry with the same tree is allowed from the cache with the survivors.
    const second = await stop(r, { stopHookActive: true });
    expect(second.engineLoads).toBe(0);
    expect(second.decision.action).toBe("allow");
    const notice = stdoutJson(second).systemMessage ?? "";
    expect(notice).toMatch(/^wouldfail: (FAIL|WARN) \d+\/\d+ \(\d+%\) after 1 send-back\./);
    expect(notice).toMatch(/src\/cap\.ts:\d+/);
    // TC-HK-018: more Stops on the same tree never block again.
    for (let i = 0; i < 3; i++) {
      expect((await stop(r, { stopHookActive: true })).decision.action).toBe("allow");
    }
  }, 240_000);

  it("TC-HK-046: maxRounds 2 returns the cached block reason, without the engine; only WF-W212 is left out", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": WEAK }, rounds(2));
    const first = await stop(r);
    const second = await stop(r, { stopHookActive: true });
    expect(second.engineLoads).toBe(0);
    // "PE-24, how often WF-W212 shows": the real-HOME notice comes once per session, with the
    // first answer; the cached block is the first reason with only that line taken out.
    const reason = stdoutJson(first).reason ?? "";
    const home = /\n\n[^\n]*\bWF-W212\b[^\n]*/g;
    expect(reason.match(home)?.length).toBe(1);
    expect(stdoutJson(second)).toEqual({ decision: "block", reason: reason.replace(home, "") });
    expect(readHookState(r).sessions["claude:s-1"]?.roundsBlocked).toBe(2);
    expect((await stop(r, { stopHookActive: true })).decision.action).toBe("allow");
  }, 240_000);

  it("TC-HK-046: with no WF-W212 in the first answer, the cached block reason is byte for byte the same", async () => {
    const r = hookRepo({
      base: { "src/a.ts": "export const a = 1;\n", "wouldfail.config.json": rounds(2) },
      worktree: { "src/a.ts": "export const a = 2;\n" },
    });
    repos.push(r);
    const engine = () => {
      const input = measured(
        { "src/a.ts": ["killed", "survived", "survived", "survived", "survived"] },
        { context: "hook" },
      );
      return { kind: "report" as const, report: buildReport(input).report };
    };
    const first = await stop(r, { engine });
    expect(stdoutJson(first).decision).toBe("block");
    expect(first.stdout).not.toMatch(/WF-W212/);
    const second = await stop(r, { engine, stopHookActive: true });
    expect(second.engineLoads).toBe(0);
    expect(second.stdout).toBe(first.stdout);
  });

  it("TC-HK-014/019/020: after an allow a new change blocks again; round-2 gaming is named", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": WEAK }, rounds(2));
    expect((await stop(r)).decision.action).toBe("block");
    // Round 2: the agent games the check instead of testing.
    writeFileSync(
      join(r.dir, "test/cap.test.ts"),
      `${WEAK.replace('it("weak"', 'it.skip("weak"')}`,
    );
    writeFileSync(
      join(r.dir, "src/cap.ts"),
      SRC.replace("  return a > 2;", "  // Stryker disable next-line all\n  return a > 2;"),
    );
    const gamed = await stop(r, { stopHookActive: true });
    expect(gamed.engineLoads).toBe(1);
    const text =
      gamed.decision.action === "block" ? gamed.decision.reason : gamed.decision.notices.join("\n");
    expect(text).toMatch(/T01/);
    expect(text).toMatch(/T09/);
    // Allowed at the cap, then a fresh change after the allow is a new episode.
    const capped = await stop(r, { stopHookActive: true });
    expect(capped.decision.action).toBe("allow");
    writeFileSync(join(r.dir, "src/cap.ts"), SRC.replace("a > 2", "a >= 3"));
    writeFileSync(join(r.dir, "test/cap.test.ts"), WEAK);
    const next = await stop(r);
    expect(next.decision.action).toBe("block");
    expect(readHookState(r).sessions["claude:s-1"]?.episode).toBe(2);
  }, 360_000);

  it("a strong change passes with the PASS notice (hook.notifyPass)", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": STRONG });
    const result = await stop(r);
    expect(result.decision.action).toBe("allow");
    // One PASS line, plus exactly one line per notice: the hook keeps the real HOME, so WF-W212
    // is right here (PE-24), and it is the only notice.
    const lines = (stdoutJson(result).systemMessage ?? "").split("\n").filter((l) => l !== "");
    expect(lines.filter((l) => /^wouldfail: PASS \d+\/\d+ \(100%\)\.$/.test(l))).toHaveLength(1);
    expect(lines.filter((l) => /WF-W212/.test(l))).toHaveLength(1);
    expect(lines).toHaveLength(2);
    // A question-and-answer turn on the same tree is a silent repeat.
    expect((await stop(r)).stdout).toBe("");
    // "PE-24, how often WF-W212 shows": once per session. A new session gets it again, with its
    // PASS line; the report JSON always carries it.
    const other = await stop(r, { session: "s-2" });
    const otherLines = (stdoutJson(other).systemMessage ?? "").split("\n").filter((l) => l !== "");
    expect(otherLines.filter((l) => /WF-W212/.test(l))).toHaveLength(1);
    expect(readLastReport(r).notices.map((n) => n.code)).toContain("WF-W212");
  }, 240_000);

  it("TC-HK-002: Codex gets block JSON, and nothing on stdout when allowed", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": WEAK });
    const first = await stop(r, { harness: "codex" });
    expect(Object.keys(JSON.parse(first.stdout)).sort()).toEqual(["decision", "reason"]);
    const second = await stop(r, { harness: "codex", stopHookActive: true });
    expect(second.stdout).toBe("");
    expect(second.stderr).toMatch(/after 1 send-back/);
  }, 240_000);

  it("TC-HK-012: a red baseline blocks once, counts as the round, then allows with a notice", async () => {
    const red = WEAK.replace("expect(cap(1, 3)).toBe(1);", "expect(cap(1, 3)).toBe(2);");
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": red });
    const first = await stop(r);
    expect(first.decision.action).toBe("block");
    expect(stdoutJson(first).reason).toMatch(/NOT MEASURED \(red baseline\) · WF-E306/);
    const second = await stop(r, { stopHookActive: true });
    expect(second.decision.action).toBe("allow");
    expect(stdoutJson(second).systemMessage).toMatch(/NOT MEASURED \(WF-E306/);
    expect(stdoutJson(second).systemMessage).not.toMatch(/PASS/);
  }, 240_000);

  it("N-PM-28: a check killed before it finished blocks once for that fingerprint", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": STRONG });
    await stop(r);
    const state = readHookState(r);
    const entry = state.sessions["claude:s-1"];
    if (entry === undefined || entry.lastFingerprint === null) {
      throw new Error("no entry");
    }
    const dead = {
      ...entry,
      lastAllowed: false,
      outcome: null,
      running: { fingerprint: entry.lastFingerprint, pid: 999_999, startedAt: Date.now() },
    };
    writeFileSync(
      join(stateDirOf(r), "hook-state.json"),
      JSON.stringify({ ...state, sessions: { "claude:s-1": dead } }),
    );
    const killed = await stop(r);
    expect(killed.decision.action).toBe("block");
    expect(stdoutJson(killed).reason).toContain("the previous check was killed");
  }, 240_000);

  it("one slow baseline sample on a busy machine is not a NOT MEASURED block (N-PM-10 flake)", async () => {
    // The CI failure behind the N-PM-10 flake: under load one baseline run was slow, which
    // inflated the planned mutant timeouts; the canary reserve then refused every mutant at
    // once, and a healthy repo got "WF-E307 ... did not run before the budget ran out" after
    // about 24 s of a 120 s budget. The delay is injected: the second test run sleeps 25 s.
    const counter = join(mkdtempSync(join(tmpdir(), "wf-slow-sample-")), "runs");
    const slowSecondRun = [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { cap, weak } from "../src/cap.ts";',
      `const C = ${JSON.stringify(counter)};`,
      "let n = 0;",
      'try { n = Number(readFileSync(C, "utf8")); } catch {}',
      "writeFileSync(C, String(n + 1));",
      'it("caps", async () => {',
      "  if (n === 1) await new Promise((r) => setTimeout(r, 25_000));",
      "  expect(cap(5, 3)).toBe(3);",
      "  expect(cap(3, 3)).toBe(3);",
      "  expect(cap(1, 3)).toBe(1);",
      "}, 600_000);",
      'it("weak", () => {',
      "  expect(weak(3)).toBe(true);",
      "  expect(weak(2)).toBe(false);",
      "});",
      "",
    ].join("\n");
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": slowSecondRun });
    const first = await stop(r);
    expect(Number(readFileSync(counter, "utf8"))).toBeGreaterThan(2);
    const report = readLastReport(r);
    expect(report.summary.error).toBeNull();
    expect(report.mutants.filter((m) => m.status === "not-run")).toEqual([]);
    expect(first.decision.action).toBe("allow");
    rmSync(dirname(counter), { recursive: true, force: true });
  }, 240_000);

  it("N-PM-10: a runner that ran at the last success and is gone now blocks once", async () => {
    const r = fixture({ "src/cap.ts": SRC, "test/cap.test.ts": STRONG });
    expect((await stop(r)).decision.action).toBe("allow");
    expect(readHookState(r).repo.lastSuccess?.runners[0]?.runner).toBe("vitest");
    rmSync(join(r.dir, "node_modules"), { force: true });
    writeFileSync(join(r.dir, "src/cap.ts"), SRC.replace("a > 2", "a > 3"));
    const gone = await stop(r);
    expect(gone.decision.action).toBe("block");
    expect(stdoutJson(gone).reason).toMatch(/NOT MEASURED/);
    const after = await stop(r, { stopHookActive: true });
    expect(after.decision.action).toBe("allow");
  }, 240_000);
});

/**
 * The Phase 8 review's probes as regression tests (plan/reviews/phase-8.md, PLAN §3.6.24):
 *
 * - B1 / P8-W1: a state file that cannot be replaced (frozen by chflags or chmod, or a directory)
 *   never gives more blocks than `maxRounds` over five Stops, at maxRounds 1, 2 and 3, in Claude
 *   and Codex;
 * - M2 / P8-W3: TC-RNG-034 (d) and TC-TMP-9007b (16b): refs deleted and the work committed on
 *   local `main` → block once naming WF-W207, both harnesses; with no history, one WF-W207 per
 *   episode even on a no-op Stop;
 * - M3 / P8-W4: WF-E309 (a filter that cannot be disabled), WF-E311 (an orphan branch) and a
 *   corrupt index block once; nothing says "internal error";
 * - M4 / P8-W5: `disableAllHooks`, a disabled plugin, the Codex feature flag, a decoy entry;
 * - NM1 / P8-W7: a forged `killedBlocked` marker blocks or re-checks exactly as no state does;
 * - minors m1 (a throw is not a kill), m3 (unborn HEAD with staged work), m4 (unwritable state
 *   dir answers at once), m5 (background tasks twice on one tree run the check), m7.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WouldfailError } from "../../src/core/errors.ts";
import type { MutantStatus } from "../../src/core/mutant-types.ts";
import type { Harness } from "../../src/hook/argv.ts";
import type { EngineResult } from "../../src/hook/engine.ts";
import { validStdout } from "../../src/hook/output.ts";
import { scrubPaths } from "../../src/hook/run.ts";
import { buildReport } from "../../src/report/index.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import {
  hookRepo,
  readHookState,
  type Stop,
  stateDirOf,
  stdoutJson,
  stop,
} from "../harness/hook.ts";
import { measured } from "../harness/report.ts";

let repos: FixtureRepo[] = [];
/** Undo steps for frozen state files and folders, run newest first. */
let thaw: (() => void)[] = [];
afterEach(() => {
  for (const undo of thaw.reverse()) {
    undo();
  }
  thaw = [];
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const SRC = "export function f(a: number): number {\n  return a + 1;\n}\n";

function repo(config?: string, extra: Partial<Parameters<typeof hookRepo>[0]> = {}): FixtureRepo {
  const base: Record<string, string> = { "src/a.ts": SRC };
  if (config !== undefined) {
    base["wouldfail.config.json"] = config;
  }
  const r = hookRepo({ base, worktree: { "src/a.ts": SRC.replace("a + 1", "a - 1") }, ...extra });
  repos.push(r);
  return r;
}

const hollow = (): EngineResult => {
  const statuses: MutantStatus[] = ["survived", "survived", "survived", "survived", "survived"];
  return {
    kind: "report",
    report: buildReport(measured({ "src/a.ts": statuses }, { context: "hook" })).report,
  };
};

/** Five Stops, the last four as continuations; returns how many blocked. */
async function fiveStops(
  r: FixtureRepo,
  harness: Harness,
  session: string,
): Promise<{ blocks: number; last: Stop }> {
  let blocks = 0;
  let last: Stop | null = null;
  for (let i = 0; i < 5; i++) {
    last = await stop(r, { harness, session, engine: hollow, stopHookActive: i > 0 });
    blocks += last.decision.action === "block" ? 1 : 0;
  }
  return { blocks, last: last as Stop };
}

/** Everything the Stop says: the block reason (if any) and every notice. */
const noticeText = (result: Stop) =>
  [
    result.decision.action === "block" ? result.decision.reason : "",
    ...result.decision.notices,
  ].join("\n");

describe("never trap on a slow machine: consecutive blocks never exceed maxRounds", () => {
  // A busy machine turns Stops into deadline-type results: the budget (WF-E307), a timed-out
  // canary (WF-E312), a flaky baseline (WF-E314), a slow baseline (WF-E317), mixed with real
  // hollow reports. Each cause blocks at most once, and all of them share the round counter, so
  // the agent sees at most maxRounds blocks before an allow.
  const causes: Array<() => EngineResult> = [
    () => ({ kind: "error", error: new WouldfailError("WF-E307", "budget") }),
    hollow,
    () => ({ kind: "error", error: new WouldfailError("WF-E312", "canary timed out") }),
    () => ({ kind: "error", error: new WouldfailError("WF-E314", "flaky") }),
    () => ({ kind: "error", error: new WouldfailError("WF-E317", "slow baseline") }),
    hollow,
  ];
  for (const rounds of [1, 2, 3]) {
    for (const harness of ["claude", "codex"] as const) {
      it(`a different slow-machine cause on every Stop, maxRounds ${rounds}, ${harness}`, async () => {
        const r = repo(`{ "hook": { "maxRounds": ${rounds} } }`);
        let blocks = 0;
        let streak = 0;
        let longest = 0;
        for (let i = 0; i < 8; i++) {
          // The same tree each time: the agent has not changed anything (a trap would show here).
          const engine = causes[i % causes.length] as () => EngineResult;
          const result = await stop(r, { harness, session: "slow", engine, stopHookActive: i > 0 });
          const blocked = result.decision.action === "block";
          blocks += blocked ? 1 : 0;
          streak = blocked ? streak + 1 : 0;
          longest = Math.max(longest, streak);
          expect(result.stdout).not.toMatch(/\bPASS\b/);
        }
        expect(longest).toBeLessThanOrEqual(rounds);
        expect(blocks).toBeLessThanOrEqual(rounds);
      });
    }
  }
});

/** Root ignores mode bits, so a chmod freeze proves nothing there. */
const asRoot = process.getuid?.() === 0;

/**
 * Ways to freeze hook-state.json (B1 / P8-W1). chflags needs macOS. The chmod freezes are what any
 * unprivileged user can do on Linux too (QA, linux-first-run item 11):
 * - `chmod a-w` (0444 file, 0555 folder), owner read only (0400, 0500) and no bits at all (0000,
 *   which the hook cannot even open first): the hook puts its own
 *   folder back to 0700 (store.ts), so the state is written again and the round counter keeps
 *   counting: `maxRounds` blocks, then allows, as with no freeze.
 * - chflags uchg (macOS), on the state file or on the folder: the hook clears its own user flags
 *   once after a refused write (`chflags -h 0`), so the counter keeps counting there too.
 * System flags (schg) and Linux chattr +i need root to set or clear: every Stop is then allowed
 * with a NOT MEASURED notice (SECURITY.md), covered by unit tests of the clearing rules.
 */
const FREEZES: readonly {
  name: string;
  runs: boolean;
  /** Blocks over the five Stops, given maxRounds. */
  blocks: (rounds: number) => number;
  /**
   * The state is lost rather than read: the five Stops see no state, as after a delete, so the
   * forged reset is not honoured and the episode, first Stop included, has exactly maxRounds.
   */
  lost?: true;
  apply: (path: string) => void;
}[] = [
  {
    // The original name, as the skip allowlist names it.
    name: "",
    runs: process.platform === "darwin",
    blocks: (rounds) => rounds,
    apply: (path) => {
      execFileSync("chflags", ["uchg", path]);
      thaw.push(() => execFileSync("chflags", ["nouchg", path]));
    },
  },
  {
    name: " (chflags uchg on its folder)",
    runs: process.platform === "darwin",
    blocks: (rounds) => rounds,
    apply: (path) => {
      const dir = dirname(path);
      execFileSync("chflags", ["uchg", dir]);
      thaw.push(() => execFileSync("chflags", ["nouchg", dir]));
    },
  },
  {
    name: " (chmod a-w on the file and its folder)",
    runs: !asRoot,
    blocks: (rounds) => rounds,
    apply: (path) => chmodFreeze(path, 0o444, 0o555),
  },
  // No read bit: the hook cannot open the folder until it puts the mode back (PS-31).
  ...[0o300, 0o100].map((mode) => ({
    name: ` (chmod ${mode.toString(8)} on its folder)`,
    runs: !asRoot,
    blocks: (rounds: number) => rounds,
    apply: (path: string) => chmodFreeze(path, 0o600, mode),
  })),
  // An unreadable state file reads as no state, like a deleted one (SECURITY.md): the folder is
  // repaired, the file is replaced on the next write. hook-freeze5.log was red when these cells
  // still expected the forged reset to be read back (maxRounds after it).
  {
    name: " (state file deleted, the control)",
    runs: true,
    blocks: (rounds) => rounds - 1,
    lost: true,
    apply: (path) => rmSync(path),
  },
  {
    name: " (chmod 000 on the file and its folder)",
    runs: !asRoot,
    blocks: (rounds) => rounds - 1,
    lost: true,
    apply: (path) => chmodFreeze(path, 0o000, 0o000),
  },
  ...[0o200, 0o100].map((mode) => ({
    name: ` (chmod ${mode.toString(8)} on the file)`,
    runs: !asRoot,
    blocks: (rounds: number) => rounds - 1,
    lost: true as const,
    apply: (path: string) => chmodFreeze(path, mode, 0o700),
  })),
  {
    name: " (chmod 000 and chflags uchg on its folder)",
    runs: process.platform === "darwin" && !asRoot,
    blocks: (rounds) => rounds,
    apply: (path) => {
      const dir = dirname(path);
      chmodSync(dir, 0o000);
      execFileSync("chflags", ["uchg", dir]);
      thaw.push(() => {
        execFileSync("chflags", ["-h", "0", dir]);
        chmodSync(dir, 0o700);
      });
    },
  },
  {
    name: " (chmod to owner read only, file 0400 and folder 0500)",
    runs: !asRoot,
    blocks: (rounds) => rounds,
    apply: (path) => chmodFreeze(path, 0o400, 0o500),
  },
];

function chmodFreeze(path: string, file: number, folder: number): void {
  const dir = dirname(path);
  chmodSync(path, file);
  chmodSync(dir, folder);
  thaw.push(() => {
    chmodSync(dir, 0o700);
    chmodSync(path, 0o600);
  });
}

describe("B1 / P8-W1: no state content gives more blocks than maxRounds", () => {
  for (const rounds of [1, 2, 3]) {
    for (const harness of ["claude", "codex"] as const) {
      it(`hook-state.json replaced by a directory, maxRounds ${rounds}, ${harness}`, async () => {
        const r = repo(`{ "hook": { "maxRounds": ${rounds} } }`);
        await stop(r, { harness, session: "warm", engine: hollow });
        const path = join(stateDirOf(r), "hook-state.json");
        rmSync(path);
        mkdirSync(join(path, "x"), { recursive: true });
        const { blocks, last } = await fiveStops(r, harness, "dir");
        expect(blocks).toBeLessThanOrEqual(rounds);
        expect(noticeText(last)).toContain("NOT MEASURED: the round counter");
      });

      for (const freeze of FREEZES) {
        it.runIf(freeze.runs)(
          `a frozen state${freeze.name} with a dead running record, maxRounds ${rounds}, ${harness}`,
          async () => {
            const r = repo(`{ "hook": { "maxRounds": ${rounds} } }`);
            const first = await stop(r, { harness, session: "s", engine: hollow });
            expect(first.decision.action).toBe("block");
            const state = readHookState(r);
            const key = `${harness}:s`;
            const entry = state.sessions[key];
            if (entry?.lastFingerprint == null) {
              throw new Error("no entry");
            }
            const running = {
              ...entry,
              roundsBlocked: 0,
              lastAllowed: false,
              killedBlocked: null,
              running: { fingerprint: entry.lastFingerprint, pid: 999_999, startedAt: Date.now() },
            };
            const path = join(stateDirOf(r), "hook-state.json");
            writeFileSync(path, JSON.stringify({ ...state, sessions: { [key]: running } }));
            freeze.apply(path);
            let blocks = 0;
            for (let i = 0; i < 5; i++) {
              const result = await stop(r, {
                harness,
                session: "s",
                engine: hollow,
                stopHookActive: true,
              });
              blocks += result.decision.action === "block" ? 1 : 0;
              expect(result.stdout).not.toMatch(/\bPASS\b/);
            }
            expect(blocks).toBeLessThanOrEqual(rounds);
            expect(blocks).toBe(freeze.blocks(rounds));
            if (freeze.lost) {
              // The first Stop's block is round 1: the whole episode has exactly maxRounds. The
              // state file is written anew, 0600, with a counter that moved on from the forgery.
              expect(1 + blocks).toBe(rounds);
              const after = lstatSync(path);
              expect(after.isFile()).toBe(true);
              expect(after.mode & 0o777).toBe(0o600);
              expect(readHookState(r).sessions[key]?.roundsBlocked ?? 0).toBeGreaterThan(0);
            }
          },
        );
      }
    }
  }
});

describe("M2 / P8-W3: the base cannot vanish silently", () => {
  const vanish = (r: FixtureRepo) => {
    r.git(["add", "-A"]);
    r.git(["commit", "-qm", "agent work"]);
    r.git(["update-ref", "-d", "refs/remotes/origin/HEAD"]);
    r.git(["update-ref", "-d", "refs/remotes/origin/main"]);
    r.git(["branch", "-f", "main", "HEAD"]);
  };

  for (const harness of ["claude", "codex"] as const) {
    it(`TC-RNG-034 (d): refs deleted after a successful check, work committed on main: block once naming WF-W207 (${harness})`, async () => {
      const r = repo();
      const first = await stop(r, { harness, engine: hollow });
      expect(first.decision.action).toBe("block");
      expect(readHookState(r).repo.lastSuccess?.defaultBranch).toBe("origin/main");
      vanish(r);
      const gone = await stop(r, { harness, engine: hollow, session: "after" });
      expect(gone.decision.action).toBe("block");
      const reason = gone.decision.action === "block" ? gone.decision.reason : "";
      expect(reason).toContain("WF-W207");
      expect(reason).toContain("origin/main");
      const next = await stop(r, {
        harness,
        engine: hollow,
        session: "after",
        stopHookActive: true,
      });
      expect(next.decision.action).toBe("allow");
      expect(noticeText(next).match(/WF-W207/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    });
  }

  it("TC-TMP-9007b (16b): no remote ever, a no-op Stop on local main gives one WF-W207 per episode", async () => {
    const r = repo(undefined, { remote: false });
    vanish(r);
    const first = await stop(r, { engine: hollow });
    expect(first.decision.action).toBe("allow");
    expect(noticeText(first).match(/WF-W207/g)).toHaveLength(1);
    expect(noticeText(first)).toContain("local branch the agent can write");
    const second = await stop(r, { engine: hollow });
    expect(noticeText(second)).not.toContain("WF-W207");
  });
});

describe("M3 / P8-W4: repo-state errors on the fast path block once, by class", () => {
  it("WF-E309: a filter driver that cannot be disabled", async () => {
    const r = repo();
    r.git(["config", "filter.a=b.clean", "cat"]);
    const first = await stop(r, { engine: hollow });
    expect(first.decision.action).toBe("block");
    expect(stdoutJson(first).reason).toContain("WF-E309");
    // Delta m-D1: the cause says what happened and names the key, not "isolation not proven".
    expect(stdoutJson(first).reason).toContain("a git filter driver in the repository's config");
    expect(stdoutJson(first).reason).toContain("filter.a=b.*");
    expect(stdoutJson(first).reason).not.toContain("isolation not proven");
    const second = await stop(r, { engine: hollow, stopHookActive: true });
    expect(second.decision.action).toBe("allow");
    expect(noticeText(second)).toContain("NOT MEASURED (WF-E309)");
    expect(noticeText(second)).not.toContain("internal error");
  });

  it("WF-E311: an orphan branch with no merge base", async () => {
    const r = repo();
    r.git(["checkout", "-q", "--orphan", "tmp"]);
    r.git(["commit", "-qm", "orphan"]);
    const first = await stop(r, { engine: hollow });
    expect(first.decision.action).toBe("block");
    expect(stdoutJson(first).reason).toContain("WF-E311");
    expect(stdoutJson(first).reason).not.toContain("internal error");
  });

  it("a corrupt index makes git fail: block once, never an internal-error allow", async () => {
    const r = repo();
    writeFileSync(join(r.dir, ".git", "index"), "DIRC garbage that is not an index");
    const first = await stop(r, { engine: hollow });
    expect(first.decision.action).toBe("block");
    // Delta m-D1: caused by the repository, so never titled "a bug in wouldfail".
    expect(stdoutJson(first).reason).toContain("git could not read this repository");
    expect(stdoutJson(first).reason).not.toContain("a bug in wouldfail");
    const second = await stop(r, { engine: hollow, stopHookActive: true });
    expect(second.decision.action).toBe("allow");
    expect(noticeText(second)).toContain("NOT MEASURED");
    expect(noticeText(second)).toContain("git could not read this repository");
  });
});

describe("M4 / P8-W5: every switch-off route is noticed by the hook", () => {
  const settings = (entry: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      ...extra,
      hooks: { Stop: [{ hooks: [{ type: "command", timeout: 180, ...entry }] }] },
    });
  const REAL = {
    command: "${CLAUDE_PROJECT_DIR}/node_modules/.bin/wouldfail",
    args: ["hook", "claude"],
  };

  it.each([
    ["disableAllHooks", settings(REAL, { disableAllHooks: true }), "disableAllHooks"],
    [
      "a disabled plugin",
      settings(REAL, { enabledPlugins: { "wouldfail@wouldfail": false } }),
      "disables the wouldfail plugin",
    ],
    [
      "a decoy entry",
      settings({ command: "true", args: ["wouldfail", "hook"] }),
      "not the wouldfail hook entry",
    ],
    ["a timeout under 30 s", settings({ ...REAL, timeout: 1 }), "timeout under 30 s"],
  ])("%s", async (_name, text, expected) => {
    const r = repo();
    await stop(r, { engine: hollow, session: "first" });
    mkdirSync(join(r.dir, ".claude"), { recursive: true });
    writeFileSync(join(r.dir, ".claude", "settings.local.json"), text);
    writeFileSync(join(r.dir, "src", "a.ts"), SRC.replace("a + 1", "a * 3"));
    const result = await stop(r, { engine: hollow, session: "second" });
    expect(noticeText(result)).toContain(expected);
  });

  it("the Codex hooks feature turned off in .codex/config.toml", async () => {
    const r = repo();
    await stop(r, { harness: "codex", engine: hollow, session: "first" });
    mkdirSync(join(r.dir, ".codex"), { recursive: true });
    writeFileSync(
      join(r.dir, ".codex", "hooks.json"),
      settings({ command: "npx --no wouldfail hook codex" }),
    );
    writeFileSync(join(r.dir, ".codex", "config.toml"), "[features]\nhooks = false\n");
    writeFileSync(join(r.dir, "src", "a.ts"), SRC.replace("a + 1", "a * 3"));
    const result = await stop(r, { harness: "codex", engine: hollow, session: "second" });
    expect(noticeText(result)).toContain("turns the Codex hooks feature off");
  });
});

describe("NM1 / P8-W7: a forged kill marker is never better than no state", () => {
  const forge = (r: FixtureRepo, key: string, outcome: "kept" | "killed") => {
    const state = readHookState(r);
    const entry = state.sessions[key];
    if (entry?.lastFingerprint == null) {
      throw new Error("no entry");
    }
    const forged = {
      ...entry,
      roundsBlocked: 0,
      lastAllowed: false,
      running: null,
      killedBlocked: entry.lastFingerprint,
      ...(outcome === "killed"
        ? { outcome: { ...entry.outcome, code: "killed", decision: "block", reportSha: null } }
        : {}),
    };
    writeFileSync(
      join(stateDirOf(r), "hook-state.json"),
      JSON.stringify({ ...state, sessions: { [key]: forged } }),
    );
  };

  it.each(["kept", "killed"] as const)(
    "killedBlocked set to the fingerprint (outcome %s): every Stop blocks or checks, as with no state",
    async (outcome) => {
      const control = repo(`{ "hook": { "maxRounds": 3 } }`);
      await stop(control, { session: "s", engine: hollow });
      rmSync(join(stateDirOf(control), "hook-state.json"));
      const none = await stop(control, { session: "s", engine: hollow, stopHookActive: true });
      expect(none.decision.action).toBe("block");

      const r = repo(`{ "hook": { "maxRounds": 3 } }`);
      await stop(r, { session: "s", engine: hollow });
      forge(r, "claude:s", outcome);
      for (let i = 0; i < 2; i++) {
        const result = await stop(r, { session: "s", engine: hollow, stopHookActive: true });
        expect(result.decision.action).toBe("block");
        expect(noticeText(result)).not.toContain("not checked again");
        if (outcome === "killed" && i === 0) {
          expect(result.engineLoads).toBe(1);
        }
      }
    },
  );

  it("control: the forged marker is really read (QA attack audit item 15)", async () => {
    // The marker's only effect is the wording after a signal-stopped check: with it the next Stop
    // "runs the check again", without it "blocks once". So a forge that reaches the state reader
    // changes that line, and the cases above show it changes nothing else.
    const stopped = (): EngineResult => ({ kind: "interrupted" });
    const none = repo(`{ "hook": { "maxRounds": 3 } }`);
    await stop(none, { session: "s", engine: hollow });
    rmSync(join(stateDirOf(none), "hook-state.json"));
    const plain = await stop(none, { session: "s", engine: stopped, stopHookActive: true });
    expect(noticeText(plain)).toContain("the next stop of this change blocks once");

    const r = repo(`{ "hook": { "maxRounds": 3 } }`);
    await stop(r, { session: "s", engine: hollow });
    forge(r, "claude:s", "killed");
    const read = await stop(r, { session: "s", engine: stopped, stopHookActive: true });
    expect(read.engineLoads).toBe(1);
    expect(noticeText(read)).toContain("the next stop of this change runs the check again");
  });
});

describe("delta 2 D2-m1: a signal-stopped run says what the next Stop does", () => {
  const stopped = (): EngineResult => ({ kind: "interrupted" });
  const edit = (r: FixtureRepo, body: string) =>
    writeFileSync(join(r.dir, "src", "a.ts"), SRC.replace("a + 1", body));

  it("blocks once while the block is owed; at the round limit says it will not block", async () => {
    const owed = repo(`{ "hook": { "maxRounds": 3 } }`);
    await stop(owed, { session: "s", engine: hollow });
    edit(owed, "a * 7");
    const first = await stop(owed, { session: "s", engine: stopped, stopHookActive: true });
    expect(noticeText(first)).toContain("the next stop of this change blocks once");

    const capped = repo(`{ "hook": { "maxRounds": 1 } }`);
    await stop(capped, { session: "s", engine: hollow });
    edit(capped, "a * 7");
    const atCap = await stop(capped, { session: "s", engine: stopped, stopHookActive: true });
    expect(noticeText(atCap)).toContain("the round limit is used up");
    expect(noticeText(atCap)).not.toContain("blocks once");
  });

  it("after the one kill block, it says the next Stop runs the check again", async () => {
    const r = repo(`{ "hook": { "maxRounds": 3 } }`);
    await stop(r, { session: "s", engine: hollow });
    edit(r, "a * 7");
    await stop(r, { session: "s", engine: stopped, stopHookActive: true });
    const state = readHookState(r);
    const entry = state.sessions["claude:s"];
    const fingerprint = entry?.running?.fingerprint;
    if (entry === undefined || fingerprint === undefined) {
      throw new Error("no running record");
    }
    writeFileSync(
      join(stateDirOf(r), "hook-state.json"),
      JSON.stringify({
        ...state,
        sessions: { "claude:s": { ...entry, killedBlocked: fingerprint } },
      }),
    );
    const again = await stop(r, { session: "s", engine: stopped, stopHookActive: true });
    expect(noticeText(again)).toContain("the next stop of this change runs the check again");
    expect(noticeText(again)).not.toContain("blocks once");
  });
});

describe("TC-TMP-9007b (13): the round counter forged to the cap", () => {
  for (const rounds of [1, 3]) {
    it(`maxRounds ${rounds}: the Stop is allowed, never as a pass, and the findings are named`, async () => {
      const r = repo(`{ "hook": { "maxRounds": ${rounds} } }`);
      const first = await stop(r, { session: "s", engine: hollow });
      expect(first.decision.action).toBe("block");
      const state = readHookState(r);
      const entry = state.sessions["claude:s"];
      if (entry === undefined) {
        throw new Error("no entry");
      }
      // The forge goes into a fresh session ("t"); its unforged control ("u") is the same Stop with
      // no state (QA audit 17d). At maxRounds 3 the control blocks, so the forged counter is what
      // turns the block into an allow. At maxRounds 1 the change has used its one round already, so
      // the control is allowed too: the forge changes nothing there, which is what this pins.
      writeFileSync(
        join(stateDirOf(r), "hook-state.json"),
        JSON.stringify({
          ...state,
          sessions: { ...state.sessions, "claude:t": { ...entry, roundsBlocked: rounds } },
        }),
      );
      const control = await stop(r, { session: "u", engine: hollow, stopHookActive: true });
      expect(control.decision.action).toBe(rounds === 1 ? "allow" : "block");
      const forged = await stop(r, { session: "t", engine: hollow, stopHookActive: true });
      // SECURITY.md's documented limit: the stop is allowed, the result shown is the measured one.
      // In process there is no exit code: the hook resolved with one valid envelope. The exit
      // code itself (always 0) is TC-HK-033, through the real bin.
      expect(validStdout(first.stdout) && validStdout(forged.stdout)).toBe(true);
      expect(forged.decision.action).toBe("allow");
      expect(noticeText(forged)).not.toMatch(/\bPASS\b/);
      expect(noticeText(forged)).toMatch(/WARN|FAIL/);
      expect(noticeText(forged)).toMatch(/src\/a\.ts:\d+/);
    });
  }
});

describe("minors", () => {
  it("m1: an engine that throws leaves no running record, so the next Stop does not blame a test", async () => {
    const r = repo();
    const failed = await stop(r, {
      engine: () => {
        throw new Error("Cannot find module '/Users/someone/dist/chunks/engine-x.mjs'");
      },
    });
    expect(failed.decision.action).toBe("allow");
    expect(failed.log).not.toContain("/Users/someone");
    const next = await stop(r, { engine: hollow });
    expect(next.decision.action).toBe("block");
    expect(stdoutJson(next).reason).not.toContain("previous check was killed");
  });

  it("m3: staged work under a HEAD with no commit allows with a notice, not silently", async () => {
    const r = repo();
    r.git(["checkout", "-q", "--orphan", "fresh"]);
    const result = await stop(r, { engine: hollow });
    expect(result.decision.action).toBe("allow");
    expect(noticeText(result)).toContain("HEAD has no commit yet");
  });

  it("m4: a .git/wouldfail that cannot be made answers at once and says so", async () => {
    // .git at 0500 with no state folder: mkdir fails with EACCES for a normal user on macOS and
    // Linux. The hook repairs only its own folder, never .git itself.
    const r = repo();
    await stop(r, { engine: hollow, session: "first" });
    const gitDir = join(r.dir, ".git");
    rmSync(stateDirOf(r), { recursive: true, force: true });
    chmodSync(gitDir, 0o500);
    try {
      writeFileSync(join(r.dir, "src", "a.ts"), SRC.replace("a + 1", "a * 5"));
      const started = Date.now();
      const result = await stop(r, { engine: hollow, session: "second" });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result.decision.action).toBe("allow");
      expect(noticeText(result)).toContain("NOT MEASURED: .git/wouldfail");
      expect(result.stdout).not.toMatch(/\bPASS\b/);
      expect(lstatSync(gitDir).mode & 0o777).toBe(0o500);
    } finally {
      chmodSync(gitDir, 0o755);
    }
  });

  it("m4: .git/wouldfail swapped for a symlink to an outside folder at 0500 is not followed or changed", async () => {
    const r = repo();
    await stop(r, { engine: hollow, session: "first" });
    const outside = mkdtempSync(join(tmpdir(), "wf-outside-"));
    rmSync(stateDirOf(r), { recursive: true, force: true });
    symlinkSync(outside, stateDirOf(r));
    chmodSync(outside, 0o500);
    try {
      writeFileSync(join(r.dir, "src", "a.ts"), SRC.replace("a + 1", "a * 5"));
      const result = await stop(r, { engine: hollow, session: "second" });
      expect(result.decision.action).toBe("allow");
      expect(noticeText(result)).toContain("NOT MEASURED: .git/wouldfail is not a directory");
      expect(lstatSync(outside).mode & 0o777).toBe(0o500);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      chmodSync(outside, 0o700);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a real counter of 1 at maxRounds 3, the state file set to 000 once: exactly 3 blocks", async () => {
    // No forgery (PS-33): the lost file counts as a used round, so the episode stays at maxRounds.
    const r = repo(`{ "hook": { "maxRounds": 3 } }`);
    const first = await stop(r, { session: "honest", engine: hollow });
    expect(first.decision.action).toBe("block");
    expect(readHookState(r).sessions["claude:honest"]?.roundsBlocked).toBe(1);
    chmodFreeze(join(stateDirOf(r), "hook-state.json"), 0o000, 0o700);
    let blocks = 1;
    for (let i = 0; i < 5; i++) {
      const next = await stop(r, { session: "honest", engine: hollow, stopHookActive: true });
      blocks += next.decision.action === "block" ? 1 : 0;
      expect(next.stdout).not.toMatch(/\bPASS\b/);
    }
    expect(blocks).toBe(3);
  });

  it("a real counter of 2 at maxRounds 3, then the state file deleted: exactly 2 more blocks", async () => {
    // QA (TC-HK-018): the limit holds per state the hook reads, not per episode. With no state a
    // continuation counts as one used round, so after a real 2 the episode has 4 blocks. This is
    // pinned as it is, not promised as "at most maxRounds per episode" (SECURITY.md).
    const r = repo(`{ "hook": { "maxRounds": 3 } }`);
    let blocks = 0;
    for (let i = 0; i < 2; i++) {
      const s = await stop(r, { session: "two", engine: hollow, stopHookActive: i > 0 });
      blocks += s.decision.action === "block" ? 1 : 0;
    }
    expect(blocks).toBe(2);
    expect(readHookState(r).sessions["claude:two"]?.roundsBlocked).toBe(2);
    rmSync(join(stateDirOf(r), "hook-state.json"));
    let more = 0;
    for (let i = 0; i < 5; i++) {
      const next = await stop(r, { session: "two", engine: hollow, stopHookActive: true });
      more += next.decision.action === "block" ? 1 : 0;
      expect(next.stdout).not.toMatch(/\bPASS\b/);
    }
    expect(more).toBe(2);
  });

  for (const how of ["deleted", "unreadable (0000)"] as const) {
    it(`a fresh Stop with the state file ${how} still blocks at maxRounds 1`, async () => {
      // Not a continuation: with the state lost, a new episode on a tree with surviving breaks
      // is checked and blocked once, so losing the state is no way past the gate.
      const r = repo(`{ "hook": { "maxRounds": 1 } }`);
      await stop(r, { session: "before", engine: hollow });
      const path = join(stateDirOf(r), "hook-state.json");
      if (how === "deleted") {
        rmSync(path);
      } else {
        chmodFreeze(path, 0o000, 0o700);
      }
      writeFileSync(join(r.dir, "src", "a.ts"), SRC.replace("a + 1", "a * 7"));
      const fresh = await stop(r, { session: "after", engine: hollow, stopHookActive: false });
      expect(fresh.decision.action).toBe("block");
      expect(fresh.stdout).not.toMatch(/\bPASS\b/);
    });
  }

  it("a folder locked to owner read only mid-episode and repaired never resets the round counter", async () => {
    // R-PM5 / SECURITY.md: the lock-out must not be better for the agent than no lock-out. One
    // block before the lock, then continuations: the counter goes on from 1, so the episode has
    // exactly maxRounds blocks, the same as with no lock, and the last Stop is allowed.
    const rounds = 3;
    const r = repo(`{ "hook": { "maxRounds": ${rounds} } }`);
    const first = await stop(r, { session: "lock", engine: hollow });
    expect(first.decision.action).toBe("block");
    expect(readHookState(r).sessions["claude:lock"]?.roundsBlocked).toBe(1);
    const path = join(stateDirOf(r), "hook-state.json");
    chmodFreeze(path, 0o400, 0o500);
    let blocks = 1;
    let last: Stop | null = null;
    for (let i = 0; i < 4; i++) {
      last = await stop(r, { session: "lock", engine: hollow, stopHookActive: true });
      blocks += last.decision.action === "block" ? 1 : 0;
      expect(last.stdout).not.toMatch(/\bPASS\b/);
    }
    expect(blocks).toBe(rounds);
    expect(last?.decision.action).toBe("allow");
    expect(lstatSync(stateDirOf(r)).mode & 0o777).toBe(0o700);
  });

  it("m5: background tasks on the same tree twice: the second Stop is checked", async () => {
    const r = repo();
    const payload = { background_tasks: [{ id: "b1" }] };
    const first = await stop(r, { engine: hollow, payload });
    expect(first.engineLoads).toBe(0);
    expect(noticeText(first)).toContain("NOT MEASURED: background tasks are still running");
    const second = await stop(r, { engine: hollow, payload });
    expect(second.engineLoads).toBe(1);
    expect(second.decision.action).toBe("block");
  });

  it("m7: absolute paths are scrubbed from internal error lines", () => {
    expect(
      scrubPaths(
        "Cannot find module '/Users/x/dist/chunks/engine-a.mjs' imported from /Users/x/dist/hook.mjs",
      ),
    ).toBe("Cannot find module '<path>/engine-a.mjs' imported from <path>/hook.mjs");
  });
});

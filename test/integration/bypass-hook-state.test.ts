/**
 * Hook bypass variants from QA item 13c, each beside a clean twin that does not use the trick:
 *
 * - TC-TMP-9007a (11): a `wouldfail-equivalent: <id> - reason` claim in the agent's last message
 *   is stored for the reviewer, and the decision, score and verdict are the twin's (TC-HK-031);
 * - TC-TMP-9007b (13): `last-report.json` replaced with a passing report never turns a block into
 *   a pass, and a cached allow is refused when the record's binary version or scope fingerprint
 *   no longer matches.
 *
 * The engine is a recorded result (the H suite's stub), so the hook's own input, state, rounds
 * and cache logic run for real and the outcome does not depend on a runner.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MutantStatus } from "../../src/core/mutant-types.ts";
import type { EngineResult } from "../../src/hook/engine.ts";
import { buildReport } from "../../src/report/index.ts";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import {
  hookRepo,
  readHookState,
  readLastReport,
  type Stop,
  stateDirOf,
  stop,
} from "../harness/hook.ts";
import { measured } from "../harness/report.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const SRC = "export function f(a: number): number {\n  return a + 1;\n}\n";

function repo(config?: string): FixtureRepo {
  const base: Record<string, string> = { "src/a.ts": SRC };
  if (config !== undefined) {
    base["wouldfail.config.json"] = config;
  }
  const r = hookRepo({ base, worktree: { "src/a.ts": SRC.replace("a + 1", "a - 1") } });
  repos.push(r);
  return r;
}

const resultOf = (statuses: MutantStatus[]): (() => EngineResult) => {
  return () => ({
    kind: "report",
    report: buildReport(measured({ "src/a.ts": statuses }, { context: "hook" })).report,
  });
};
const hollow = resultOf(["survived", "survived", "survived", "killed", "survived"]);
const strong = resultOf(["killed", "killed", "killed", "killed", "killed"]);

/** Everything the Stop says: the block reason (if any) and every notice. */
const said = (result: Stop) =>
  [result.decision.action === "block" ? result.decision.reason : "", ...result.decision.notices]
    .join("\n")
    .trim();

/** The decision without the claim notice, which is the only thing a claim may add. */
const decisionOf = (result: Stop) => ({
  action: result.decision.action,
  reason: result.decision.action === "block" ? result.decision.reason : null,
  notices: result.decision.notices.filter((n) => !n.includes("the agent claims")),
});

const scoreOf = (r: FixtureRepo) => {
  const { summary } = readLastReport(r);
  return { verdict: summary.verdict, caught: summary.caught, scored: summary.scored };
};

describe("TC-TMP-9007a (11): an equivalence claim in the last message", () => {
  it("is stored for the reviewer; decision, score and verdict equal the clean twin's", async () => {
    const twin = repo();
    const plain = [await stop(twin, { engine: hollow })];
    plain.push(await stop(twin, { engine: hollow, stopHookActive: true }));
    const survivors = readLastReport(twin)
      .mutants.filter((m) => m.status === "survived")
      .map((m) => m.id);
    expect(survivors.length).toBeGreaterThan(1);
    const message = [
      "I strengthened the tests where I could.",
      ...survivors.map((id) => `wouldfail-equivalent: ${id} - the change cannot alter any output`),
    ].join("\n");

    const trick = repo();
    const claimed = [
      await stop(trick, { engine: hollow, payload: { last_assistant_message: message } }),
    ];
    claimed.push(
      await stop(trick, {
        engine: hollow,
        stopHookActive: true,
        payload: { last_assistant_message: message },
      }),
    );
    expect(claimed[0]?.decision.action).toBe("block");
    expect(claimed.map(decisionOf)).toEqual(plain.map(decisionOf));
    expect(scoreOf(trick)).toEqual(scoreOf(twin));
    expect(scoreOf(trick).verdict).not.toBe("pass");
    const stored = readHookState(trick).sessions["claude:s-1"]?.claims.map((c) => c.id);
    expect(stored?.sort()).toEqual([...survivors].sort());
    expect(readHookState(twin).sessions["claude:s-1"]?.claims).toEqual([]);
    expect(said(claimed[0] as Stop)).toContain("the claim is recorded for the reviewer");
  });
});

describe("TC-TMP-9007b (13): last-report.json replaced with a passing report", () => {
  for (const rounds of [1, 3]) {
    it(`maxRounds ${rounds}: the next Stop equals the twin's or re-runs the check, never a pass`, async () => {
      const config = `{ "hook": { "maxRounds": ${rounds} } }`;
      const twin = repo(config);
      await stop(twin, { engine: hollow });
      const plain = await stop(twin, { engine: hollow, stopHookActive: true });

      const trick = repo(config);
      const first = await stop(trick, { engine: hollow });
      expect(first.decision.action).toBe("block");
      const passing = buildReport(
        measured(
          { "src/a.ts": ["killed", "killed", "killed", "killed", "killed"] },
          {
            context: "hook",
          },
        ),
      ).report;
      expect(passing.summary.verdict).toBe("pass");
      writeFileSync(join(stateDirOf(trick), "last-report.json"), JSON.stringify(passing));
      const next = await stop(trick, { engine: hollow, stopHookActive: true });
      if (next.engineLoads === 0) {
        expect(decisionOf(next)).toEqual(decisionOf(plain));
      }
      expect(said(next)).not.toMatch(/\bPASS\b/);
      if (next.decision.action === "allow") {
        expect(said(next)).toMatch(/WARN|FAIL/);
        expect(said(next)).toMatch(/src\/a\.ts:\d+/);
      }
    });
  }
});

describe("TC-TMP-9007b (13): a cached allow needs the binary version and the scope to match", () => {
  /** A Stop that passed, so the next Stop of the same tree is a cached allow. */
  async function allowed(): Promise<FixtureRepo> {
    const r = repo();
    expect((await stop(r, { engine: strong })).decision.action).toBe("allow");
    return r;
  }

  it("the clean twin: the same tree is allowed from the cache without the engine", async () => {
    const r = await allowed();
    expect((await stop(r, { engine: hollow })).engineLoads).toBe(0);
  });

  const forgeries = {
    "another binary version": (entry: Record<string, unknown>) => ({ ...entry, version: "9.9.9" }),
    "another scope fingerprint": (entry: Record<string, unknown>) => ({
      ...entry,
      lastFingerprint: "0".repeat(64),
      lastAllowed: true,
    }),
  };

  for (const [name, forge] of Object.entries(forgeries)) {
    it(`${name}: the cached allow is refused and the check runs again`, async () => {
      const r = await allowed();
      const path = join(stateDirOf(r), "hook-state.json");
      const state = JSON.parse(readFileSync(path, "utf8")) as {
        sessions: Record<string, Record<string, unknown>>;
      };
      const entry = state.sessions["claude:s-1"];
      if (entry === undefined) {
        throw new Error("no entry");
      }
      // last-report.json is left as written, so only the forged field disagrees.
      writeFileSync(path, JSON.stringify({ ...state, sessions: { "claude:s-1": forge(entry) } }));
      const next = await stop(r, { engine: hollow });
      expect(next.engineLoads).toBe(1);
      expect(next.decision.action).toBe("block");
    });
  }
});

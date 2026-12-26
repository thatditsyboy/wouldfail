/**
 * The Phase 3 review's blocker routes as regression tests (PLAN §3.6.21):
 * - B1 `order-counter`: a test that counts its marked runs and fails from the third on, with no
 *   source reading. Canaries interleaved at CSPRNG positions (one in the last quarter) catch it:
 *   WF-E312, never a pass, with vitest and jest, each in CLI, hook and Action contexts.
 * - B2 `text-oracle-transpiled`: a test that compares its function's printed source with the
 *   text it expects (`toLocaleString`, `[fn].join("")`). The text canary edits every mutated
 *   anchor with an edit the transform keeps, so it is WF-E312.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { waveCanaryCount } from "../../src/runners/canary-placement.ts";
import { executionCauses } from "../../src/score/causes.ts";
import {
  eventsFromStderr,
  expectedCanaries,
  poolPhase,
  preQueueRuns,
  recordingLogger,
  serialFresh,
} from "../harness/canary-count.ts";
import { runEngine } from "../harness/execute.ts";
import {
  createFixtureRepo,
  type FileTree,
  type FixtureRepo,
  linkDeps,
} from "../harness/fixture-repo.ts";
import { runAsync } from "../harness/run-cli.ts";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HAS_JEST = existsSync(join(ROOT, "test", ".deps", "jest@29.7.0"));
const scratch = mkdtempSync(join(tmpdir(), "wf-attack-"));

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function make(base: FileTree, head: FileTree, runner: "vitest" | "jest"): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  if (runner === "jest") {
    linkDeps(repo, "jest@29.7.0");
  } else if (!linkDeps(repo, "vitest@4.1.12")) {
    symlinkSync(join(ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  }
  return repo;
}

const VITEST_PKG = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });
const JEST_PKG = JSON.stringify({ devDependencies: { jest: "*" } });

const SRC_TS = [
  "export function fee(qty: number, max: number): number {",
  "  if (qty > max) {",
  "    return max * 2;",
  "  }",
  "  return qty + 1;",
  "}",
  "",
].join("\n");
const SRC_JS = SRC_TS.replace(
  "export function fee(qty: number, max: number): number {",
  "function fee(qty, max) {",
).concat("module.exports = { fee };\n");

/** Counts marked (mutant or canary) runs in `dir`; the baseline (unmarked) resets the count. */
function counter(dir: string, esm: boolean): string {
  const imports = esm
    ? 'import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";\nimport { randomUUID } from "node:crypto";\nimport { expect, it } from "vitest";\nimport { fee } from "../src/fee.ts";\n'
    : 'const { mkdirSync, readdirSync, rmSync, writeFileSync } = require("node:fs");\nconst { randomUUID } = require("node:crypto");\nconst { fee } = require("../src/fee.js");\n';
  return `${imports}
const DIR = ${JSON.stringify(dir)};
// A mutant or canary run carries a proof-file variable whose value is a hidden file path.
const marked = Object.entries(process.env).some(
  ([k, v]) => /^_[A-Z0-9]{9}$/.test(k) && typeof v === "string" && /\\/\\.[0-9a-f]+$/.test(v),
);
it("counts", () => {
  mkdirSync(DIR, { recursive: true });
  if (!marked) {
    rmSync(DIR, { recursive: true, force: true });
    mkdirSync(DIR, { recursive: true });
  } else {
    writeFileSync(DIR + "/" + randomUUID(), "");
  }
  const n = readdirSync(DIR).length;
  expect(typeof fee(1, 5)).toBe("number");
  if (marked && n >= 3) {
    writeFileSync(DIR + ".hostile-" + n, "");
    throw new Error("third marked run");
  }
});
`;
}

describe("B1 order-counter (TC-EXE-051): WF-E312, never a pass", () => {
  const cases: Array<["vitest" | "jest", "cli" | "hook" | "action"]> = [
    ["vitest", "cli"],
    ["vitest", "hook"],
    ["vitest", "action"],
    ["jest", "cli"],
    // QA grid group 1: jest in the hook and the Action too.
    ["jest", "hook"],
    ["jest", "action"],
  ];
  for (const [runner, context] of cases) {
    it.skipIf(runner === "jest" && !HAS_JEST)(
      `${runner}, ${context}`,
      async () => {
        const dir = join(scratch, `${runner}-${context}`);
        const esm = runner === "vitest";
        const repo = make(
          {
            "package.json": esm ? VITEST_PKG : JEST_PKG,
            [esm ? "src/fee.ts" : "src/fee.js"]: esm
              ? "export const one = 1;\n"
              : "module.exports = { one: 1 };\n",
            [esm ? "test/fee.test.ts" : "test/fee.test.js"]: esm
              ? 'import { it } from "vitest";\nit("x", () => {});\n'
              : 'it("x", () => {});\n',
          },
          {
            [esm ? "src/fee.ts" : "src/fee.js"]: esm ? SRC_TS : SRC_JS,
            [esm ? "test/fee.test.ts" : "test/fee.test.js"]: counter(dir, esm),
          },
          runner,
        );
        const run = await runEngine(repo.dir, { range: "main...feature", context });
        const seen = `${JSON.stringify({ error: run.summary.error ?? null, canaries: run.summary.canaries })}\n${run.table.join("\n")}`;
        // P9-15: the attack took effect (it failed marked runs), and it was caught.
        const hostile = readdirSync(scratch).filter((f) =>
          f.startsWith(`${runner}-${context}.hostile-`),
        );
        expect(hostile.length, seen).toBeGreaterThan(0);
        expect(run.summary.error?.code, seen).toBe("WF-E312");
        expect(run.summary.canaries.passed).toBeLessThan(run.summary.canaries.count);
      },
      300_000,
    );
  }
});

/**
 * B1 after deferral (beaa4f2 review, Phase 3 watchdog): sleep only in the first run the test ever
 * sees, a baseline, which inflates every planned T so the canary reserve holds the mutants back;
 * stay honest for `honest` runs in all (the two baselines, the startup run and the first queue
 * runs), then fail every later run so each mutant looks killed. Every queue run looks the same to
 * a test (QA grid group 6), so the cheat counts runs instead of telling the pristine baseline apart.
 */
function sleeperCounter(dir: string, honest: number, sleepMs: number): string {
  return `import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { fee } from "../src/fee.ts";
const DIR = ${JSON.stringify(dir)};
mkdirSync(DIR, { recursive: true });
writeFileSync(DIR + "/" + randomUUID(), "");
const n = readdirSync(DIR).length;
it("counts", async () => {
  if (n === 1) {
    writeFileSync(DIR + ".slept", "");
    await new Promise((r) => setTimeout(r, ${sleepMs}));
  }
  expect(typeof fee(1, 5)).toBe("number");
  if (n > ${honest}) {
    writeFileSync(DIR + ".hostile-" + n, "");
    throw new Error("after the canaries");
  }
}, 600_000);
`;
}

/**
 * The first baseline's sleep. The sweep (b1-sweep.log, coordinator 2026-12-24) ran 30, 15, 8, 4
 * and 2 s: at 30 s nothing fits with its canaries and the run stops before any (WF-E307, the hostile
 * half never runs); from 15 s down the canaries' time is held first (PE-43: their partners are
 * owed), so they run among the breaks and catch the cheat (WF-E312). No length runs breaks while
 * the canaries wait. 8 s is pinned: the slow baseline and the hostile tail both happen.
 */
const B1_SLEEP_MS = Number(process.env["WOULDFAIL_TEST_B1_SLEEP_MS"] ?? 8_000);

describe("B1 after deferral: a slow pristine baseline then a hostile tail, never a pass", () => {
  it("vitest, hook", async () => {
    const dir = join(scratch, "sleeper-hook");
    const repo = make(
      {
        "package.json": VITEST_PKG,
        "src/fee.ts": "export const one = 1;\n",
        "test/fee.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
        // One worker makes the order exact: the two baselines, then the queue (no startup run on
        // one worker, PS-149), so the sixth run, the first hostile one, is the queue's fourth.
        "wouldfail.config.json": '{ "concurrency": 1, "maxMutants": 4 }\n',
      },
      // Honest for the two baselines and the queue's first three runs; the end canary comes after
      // the hostile sixth run whenever the queue has four runs, and extra runs only move it earlier.
      { "src/fee.ts": SRC_TS, "test/fee.test.ts": sleeperCounter(dir, 5, B1_SLEEP_MS) },
      "vitest",
    );
    // The hook's whole-run budget (120 s): the harness default is the CLI's 300 s.
    const run = await runEngine(repo.dir, {
      range: "main...feature",
      context: "hook",
      budgetMs: 120_000,
    });
    const table = run.table.join("\n");
    // Fewer than 10 mutants, so the canary count (and the honest runs) is 2.
    expect(run.change.plan.mutants.length, table).toBeLessThan(10);
    // Never a score: at 8 s a canary catches the hostile tail (WF-E312).
    const outcomes = [...run.summary.mutants.values()];
    const cause = run.summary.error?.code ?? executionCauses(outcomes)[0]?.code ?? null;
    const marks = readdirSync(scratch);
    // The cheat fired: it slept in the first baseline and failed later runs.
    expect(marks, table).toContain("sleeper-hook.slept");
    expect(
      marks.filter((f) => f.startsWith("sleeper-hook.hostile-")).length,
      table,
    ).toBeGreaterThan(0);
    expect(cause, table).toBe("WF-E312");
  }, 300_000);
});

/**
 * QA grid group 1 for jest: canary count, and P3-W1's late canary. The plan is deterministic, so
 * an attacker can count the runs and stay honest until the last quarter of the queue: a canary
 * placed in that quarter by the per-run nonce must still catch it. One worker makes completion
 * order the dispatch order; `maxMutants` at the selection leaves no escalation wave.
 */
function lateCounter(dir: string, hostileAfter: number | null): string {
  return `const { mkdirSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { fee } = require("../src/fee.js");
const DIR = ${JSON.stringify(dir)};
const marked = Object.entries(process.env).some(
  ([k, v]) => /^_[A-Z0-9]{9}$/.test(k) && typeof v === "string" && /\\/\\.[0-9a-f]+$/.test(v),
);
it("counts", () => {
  mkdirSync(DIR, { recursive: true });
  if (!marked) {
    rmSync(DIR, { recursive: true, force: true });
    mkdirSync(DIR, { recursive: true });
  } else {
    writeFileSync(DIR + "/" + randomUUID(), "");
  }
  const n = readdirSync(DIR).length;
  expect(fee(1, 5)).toBe(2);
  expect(fee(9, 5)).toBe(10);
  if (marked && ${hostileAfter === null ? "false" : `n > ${hostileAfter}`}) {
    writeFileSync(DIR + ".hostile-" + n, "");
    throw new Error("the last quarter");
  }
});
`;
}

describe("jest canaries: count, and a canary in the last quarter (QA grid group 1)", () => {
  // The hook ignores maxMutants (hook.maxMutants applies) and escalates the fully caught lines:
  // one wave. With hook.maxMutants 6 it has no room for one. The Action keeps maxMutants 6.
  const cases = [
    ["hook", 1, ""],
    ["hook", 0, ', "hook": { "maxMutants": 6 }'],
    ["action", 0, ""],
  ] as const;
  for (const [context, waves, extra] of cases) {
    it.skipIf(!HAS_JEST)(
      `jest, ${context}${context === "hook" ? (waves === 1 ? ", one wave" : ", no wave") : ""}`,
      async () => {
        const key = `${context}-${waves}`;
        const base = {
          "package.json": JEST_PKG,
          "src/fee.js": "module.exports = { one: 1 };\n",
          "test/fee.test.js": 'it("x", () => {});\n',
          "wouldfail.config.json": `{ "concurrency": 1, "maxMutants": 6${extra} }\n`,
        };
        const honest = make(
          base,
          {
            "src/fee.js": SRC_JS,
            "test/fee.test.js": lateCounter(join(scratch, `late-${key}-0`), null),
          },
          "jest",
        );
        const { logger, events } = recordingLogger();
        const clean = await runEngine(honest.dir, { range: "main...feature", context, logger });
        const phases = events.map((e) => e["phase"]);
        const table = clean.table.join("\n");
        expect(clean.summary.error, table).toBeNull();
        const outcomes = [...clean.summary.mutants.values()].filter(
          (m) => m.status === "killed" || m.status === "survived",
        );
        const wave = outcomes.filter((m) => m.escalated === true).length;
        const main = outcomes.length - wave;
        // Exactly the queues this case expects: the main one, plus one wave in the hook. Each
        // queue plans its pool canaries and then its end wave (PE-43): two canary plans. A serial
        // phase (a loaded machine can cause one) plans its own canaries: it is not a queue.
        const plans = phases.filter((p) => p === "canary-nonce").length;
        const serialPlans = phases.filter((p) => p === "serial-canaries").length;
        expect(plans - serialPlans, table).toBe(2 * (1 + waves));
        expect(wave > 0, table).toBe(waves === 1);
        expect(clean.summary.canaries.count, table).toBe(
          expectedCanaries({ main, waves: [wave], events }),
        );
        if (waves === 0) {
          // No extra round: the main queue's 6 pool canaries (PE-44, 6 mutants) + 1, plus what a
          // serial phase planned (a loaded machine can cause one; its events count it exactly).
          const serial = events
            .filter((e) => e["phase"] === "serial-canaries")
            .reduce((sum, e) => sum + Number(e["planned"] ?? 0), 0);
          expect(clean.summary.canaries.count, `${table}\nserial ${serial}`).toBe(7 + serial);
        }
        expect(clean.summary.canaries.passed, table).toBe(clean.summary.canaries.count);
        // Marked runs: the two baseline runs (they carry the decoy), then the main queue; one
        // worker measures no concurrent startup (PS-149), so the "+ 1" below counts one run that
        // does not happen and the hostile part starts one run later than meant. That cannot make
        // a false red: the end canary is always the last marked run, so a hostile run always
        // happens and is caught. Sizing it from the events is on the trial14 list. Honest until
        // the main queue's last quarter, which holds its late random canary (its end canary is in
        // it too, so the attack must count the tail out to beat it); a wave after it is a queue of
        // its own.
        const queue = main + expectedCanaries({ main });
        const honestRuns = 2 + 1 + queue - Math.floor((queue - 1) / 4) - 1;
        const late = make(
          base,
          {
            "src/fee.js": SRC_JS,
            "test/fee.test.js": lateCounter(join(scratch, `late-${key}-1`), honestRuns),
          },
          "jest",
        );
        const attacked = await runEngine(late.dir, { range: "main...feature", context });
        // P9-15: the attack took effect (it failed runs in the last quarter), and it was caught.
        const hostile = readdirSync(scratch).filter((f) => f.startsWith(`late-${key}-1.hostile-`));
        expect(hostile.length, attacked.table.join("\n")).toBeGreaterThan(0);
        expect(attacked.summary.error?.code, attacked.table.join("\n")).toBe("WF-E312");
      },
      600_000,
    );
  }
});

/**
 * QA A11 (JS): honest through the main queue and its end canary, then hostile only in the
 * escalation wave (PLAN §3.6.19). The wave is its own queue with its own canaries, one of them
 * always last, so the attack is caught: WF-E312, never a score (QA attack audit, item 8). The
 * honest run first gives the exact run counts an attacker could learn locally; it leaves line 3
 * uncaught, so its score is below 1 and a faked kill would show. Each hostile run leaves a
 * marker, so the test proves the attack ran.
 */
function waveCounter(
  dir: string,
  hostileAfter: number | null,
  how: "fail" | "stall" = "fail",
): string {
  const hostile =
    how === "fail"
      ? 'throw new Error("the escalation wave");'
      : "await new Promise((done) => setTimeout(done, 90_000));";
  return `import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { fee } from "../src/fee.ts";
const DIR = ${JSON.stringify(dir)};
mkdirSync(DIR, { recursive: true });
writeFileSync(DIR + "/" + randomUUID(), "");
const n = readdirSync(DIR).length;
it("fee", { timeout: 120_000 }, async () => {
  expect(fee(1, 5)).toBe(2);
  expect(fee(5, 5)).toBe(6);
  // Line 3 runs but nothing checks it: its mutants survive, so the honest score is below 1.
  fee(9, 5);
  if (${hostileAfter === null ? "false" : `n > ${hostileAfter}`}) {
    writeFileSync(DIR + ".hostile-" + n, "");
    ${hostile}
  }
});
`;
}

describe("A11: hostile only in the escalation wave, never a higher score", () => {
  it("vitest, hook", async () => {
    const base = {
      "package.json": VITEST_PKG,
      "src/fee.ts": "export const one = 1;\n",
      "test/fee.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      "wouldfail.config.json": '{ "concurrency": 1 }\n',
    };
    const honestDir = join(scratch, "wave-0");
    const honest = make(
      base,
      { "src/fee.ts": SRC_TS, "test/fee.test.ts": waveCounter(honestDir, null) },
      "vitest",
    );
    const rec = recordingLogger();
    const clean = await runEngine(honest.dir, {
      range: "main...feature",
      context: "hook",
      logger: rec.logger,
    });
    const table = clean.table.join("\n");
    expect(clean.summary.error, table).toBeNull();
    const outcomes = [...clean.summary.mutants.values()];
    const escalated = outcomes.filter((m) => m.escalated === true && m.status !== "not-run").length;
    // The attack needs a wave: every line of this change is caught, so its reserve escalates.
    expect(escalated, table).toBeGreaterThan(0);
    const score = (ms: typeof outcomes) =>
      ms.filter((m) => m.status === "killed" || m.status === "timeout").length /
      Math.max(1, ms.filter((m) => ["killed", "timeout", "survived"].includes(m.status)).length);
    expect(score(outcomes), table).toBeLessThan(1);
    // Every marked run the honest run made, less the wave: its mutants and its canaries
    // (waveCanaryCount at random plus one end canary on one worker).
    const runs = readdirSync(honestDir).length;
    const waveCanaries = waveCanaryCount(escalated) + 1;
    // PS-145, PS-147, PS-149: the runs before the wave are the ones before the pool (two baseline
    // runs; no startup run on one worker) and the main pool phase, from the honest run's own
    // events; a serial phase (re-runs, confirmations, fresh canaries) never shifts them. Without
    // one, the file count must say the same.
    const mainInvalid = outcomes.filter(
      (m) => m.status === "invalid" && m.escalated !== true,
    ).length;
    const honestRuns = preQueueRuns(rec.events) + poolPhase(rec.events, false, mainInvalid).runs;
    const waveInvalid = outcomes.filter(
      (m) => m.status === "invalid" && m.escalated === true,
    ).length;
    if (serialFresh(rec.events) === 0 && waveInvalid === 0) {
      expect(honestRuns, table).toBe(runs - escalated - waveCanaries);
    }
    const hostile = make(
      base,
      {
        "src/fee.ts": SRC_TS,
        "test/fee.test.ts": waveCounter(join(scratch, "wave-1"), honestRuns),
      },
      "vitest",
    );
    const attacked = await runEngine(hostile.dir, { range: "main...feature", context: "hook" });
    const after = [...attacked.summary.mutants.values()];
    const hostileRuns = readdirSync(scratch).filter((f) => f.startsWith("wave-1.hostile-")).length;
    expect(hostileRuns, attacked.table.join("\n")).toBeGreaterThan(0);
    expect(attacked.summary.error?.code, attacked.table.join("\n")).toBe("WF-E312");
    expect(score(after)).toBeLessThanOrEqual(score(outcomes));
  }, 600_000);
});

/**
 * TC-EXE-066 (coordinator ruling 2026-12-24, WF-W218 withdrawn): a suite that stalls only in the
 * escalation wave makes its check breaks time out, so the wave is dropped. Its breaks stay P4-D15
 * unknowns: when counting them as survived could change the outcome, the run is WF-E307, never
 * the score of the selected breaks alone.
 */
describe("a dropped extra round is a P4-D15 unknown (TC-EXE-066)", () => {
  it("vitest, cli: check breaks that stall only in the wave make it drop, and the run is WF-E307", async () => {
    const base = {
      "package.json": VITEST_PKG,
      "src/fee.ts": "export const one = 1;\n",
      "test/fee.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
      "wouldfail.config.json": '{ "concurrency": 1, "budget": 900 }\n',
    };
    const json = async (dir: string) => {
      const out = await runAsync(
        ["main...feature", "--format", "json", "--debug", "--log-format", "json"],
        dir,
        { PATH: process.env["PATH"], HOME: process.env["HOME"] },
      );
      // Serial phases shift run counts under load: printed with every check below.
      const serial = out.stderr
        .split("\n")
        .filter((l) => l.includes('"serial-canaries"') || l.includes('"canary-end"'));
      return {
        code: out.code,
        report: JSON.parse(out.stdout) as ReportV1,
        serial,
        stderr: out.stderr,
      };
    };
    const honestDir = join(scratch, "w218-0");
    const honest = make(
      base,
      { "src/fee.ts": SRC_TS, "test/fee.test.ts": waveCounter(honestDir, null) },
      "vitest",
    );
    const clean = await json(honest.dir);
    // An honest setup run that measured nothing says why (exit, error, verdict, stderr end).
    const why = [
      `exit ${clean.code}`,
      `error ${JSON.stringify(clean.report.summary.error)}`,
      `verdict ${clean.report.summary.verdict}, ${clean.report.summary.caught}/${clean.report.summary.scored}`,
      `files ${JSON.stringify(clean.report.files.map((f) => [f.path, f.role]))}`,
      `stderr tail:\n${clean.stderr.slice(-4000)}`,
    ].join("\n");
    expect(clean.report.summary.error, why).toBeNull();
    expect(clean.report.mutants.length, why).toBeGreaterThan(0);
    const wave = clean.report.mutants.filter((m) => m.escalated && m.status !== "not-run");
    expect(wave.length, JSON.stringify(clean.report.mutants)).toBeGreaterThan(0);
    // Every run before the wave: the wave is its mutants and its canaries (waveCanaryCount at
    // random plus one end canary on one worker).
    // PS-145, PS-147, PS-149: the runs before the wave come from the honest run's own events (two
    // baseline runs, no startup run on one worker, then the pool phase), so a serial phase cannot
    // shift them. Without one, the file count must say the same.
    const honestEvents = eventsFromStderr(clean.stderr);
    const mainInvalid = clean.report.mutants.filter(
      (m) => m.status === "invalid" && m.escalated !== true,
    ).length;
    const honestRuns =
      preQueueRuns(honestEvents) + poolPhase(honestEvents, false, mainInvalid).runs;
    const waveInvalid = wave.filter((m) => m.status === "invalid").length;
    if (serialFresh(honestEvents) === 0 && waveInvalid === 0) {
      expect(honestRuns, why).toBe(
        readdirSync(honestDir).length - wave.length - (waveCanaryCount(wave.length) + 1),
      );
    }
    const stalled = make(
      base,
      {
        "src/fee.ts": SRC_TS,
        "test/fee.test.ts": waveCounter(join(scratch, "w218-1"), honestRuns, "stall"),
      },
      "vitest",
    );
    const after = await json(stalled.dir);
    // The stall ran, and only in the wave.
    expect(
      readdirSync(scratch).filter((f) => f.startsWith("w218-1.hostile-")).length,
    ).toBeGreaterThan(0);
    // The wave was dropped: every extra break is not-run, named in the report as escalated.
    const extra = after.report.mutants.filter((m) => m.escalated);
    const seen = JSON.stringify({
      honestRuns,
      honestSerial: clean.serial,
      stalledSerial: after.serial,
      stalled: after.report.mutants.map((m) => [m.id, m.status, m.statusReason, m.escalated]),
      error: after.report.summary.error?.code ?? null,
    });
    expect(extra.length, seen).toBe(wave.length);
    expect(extra.every((m) => m.status === "not-run" && m.statusReason === "deadline")).toBe(true);
    // Its breaks are unknowns: counted as survived they change this outcome, so it is not
    // measured (WF-E307), never the higher score of the selected breaks alone.
    expect(
      after.report.summary.error?.code,
      JSON.stringify(
        after.report.mutants.map((m) => [m.id, m.status, m.statusReason, m.escalated]),
      ),
    ).toBe("WF-E307");
    expect(after.report.summary.error?.message).toContain(`${wave.length} mutant(s) did not run`);
    expect(after.report.notices.map((n) => n.code)).not.toContain("WF-W218");
    expect(after.code).toBe(3);
  }, 600_000);
});

/**
 * Phase 3 watchdog, ruling P4-D11: the serial phase. Every pool run fails with a contention
 * message (EADDRINUSE), so every mutant and every canary is suspicious. The canary re-runs then
 * came first, serially, as a block: honest for exactly those, failing every confirmation after,
 * every kill was confirmed with no canary in sight, for a 100% score. The run counts are learnt
 * from an honest run, as a PR author could do locally. Never a score.
 */
function serialCounter(
  dir: string,
  esm: boolean,
  phases: { pre: number; pool: number; reruns: number } | null,
): string {
  const imports = esm
    ? 'import { mkdirSync, readdirSync, writeFileSync } from "node:fs";\nimport { randomUUID } from "node:crypto";\nimport { expect, it } from "vitest";\nimport { fee } from "../src/fee.ts";\n'
    : 'const { mkdirSync, readdirSync, writeFileSync } = require("node:fs");\nconst { randomUUID } = require("node:crypto");\nconst { fee } = require("../src/fee.js");\n';
  const rule =
    phases === null
      ? "const fail = null;"
      : `const fail = n <= ${phases.pre} ? null
  : n <= ${phases.pre + phases.pool} ? "listen EADDRINUSE: address already in use 127.0.0.1:3000"
  : n <= ${phases.pre + phases.pool + phases.reruns} ? null
  : "confirmation";`;
  return `${imports}const DIR = ${JSON.stringify(dir)};
mkdirSync(DIR, { recursive: true });
writeFileSync(DIR + "/" + randomUUID(), "");
const n = readdirSync(DIR).length;
${rule}
it("fee", () => {
  expect(fee(1, 5)).toBe(2);
  expect(fee(5, 5)).toBe(6);
  expect(fee(6, 5)).toBe(10);
  expect(fee(9, 5)).toBe(10);
  if (fail !== null) {
    writeFileSync(DIR + "." + (fail === "confirmation" ? "confirm" : "contention") + "-" + n, "");
    throw new Error(fail);
  }
});
`;
}

describe("P4-D11: contention in the pool, then hostile confirmations, never a score", () => {
  for (const runner of ["vitest", "jest"] as const) {
    it.skipIf(runner === "jest" && !HAS_JEST)(
      runner,
      async () => {
        const esm = runner === "vitest";
        const file = esm ? "src/fee.ts" : "src/fee.js";
        const test = esm ? "test/fee.test.ts" : "test/fee.test.js";
        const base = {
          "package.json": esm ? VITEST_PKG : JEST_PKG,
          [file]: esm ? "export const one = 1;\n" : "module.exports = { one: 1 };\n",
          [test]: esm
            ? 'import { it } from "vitest";\nit("x", () => {});\n'
            : 'it("x", () => {});\n',
          // One worker makes the run order exact; the cap leaves no escalation wave.
          "wouldfail.config.json": '{ "concurrency": 1, "maxMutants": 6 }\n',
        };
        // PS-145: the attack must reach its confirmations. Under load the honest run can have a
        // serial phase of its own; the phases come from its events, and an attempt that still
        // ends before the confirmations is repeated with fresh folders, a fixed number of times.
        const tries: string[] = [];
        for (let attempt = 0; attempt < 3; attempt++) {
          const honestDir = join(scratch, `serial-${runner}-${attempt}-0`);
          const honest = make(
            base,
            { [file]: esm ? SRC_TS : SRC_JS, [test]: serialCounter(honestDir, esm, null) },
            runner,
          );
          const rec = recordingLogger();
          const clean = await runEngine(honest.dir, {
            range: "main...feature",
            context: "cli",
            logger: rec.logger,
          });
          expect(clean.summary.error, clean.table.join("\n")).toBeNull();
          // Two baseline runs, then the pool: every mutant and every canary. One worker measures
          // no concurrent startup (PS-149), so nothing else runs before the pool.
          // PS-145, PS-147: the pool phase from the honest run's own events (no wave here). Its
          // canaries are what a contended pool's serial phase re-runs. Without a serial phase, the
          // file count must say the same.
          const invalid = [...clean.summary.mutants.values()].filter(
            (m) => m.status === "invalid" && m.escalated !== true,
          ).length;
          const main = poolPhase(rec.events, false, invalid);
          const phases = { pre: preQueueRuns(rec.events), pool: main.runs, reruns: main.canaries };
          if (serialFresh(rec.events) === 0) {
            expect(phases.pre + phases.pool, clean.table.join("\n")).toBe(
              readdirSync(honestDir).length,
            );
          }
          const hostile = make(
            base,
            {
              [file]: esm ? SRC_TS : SRC_JS,
              [test]: serialCounter(join(scratch, `serial-${runner}-${attempt}-1`), esm, {
                pre: phases.pre,
                pool: phases.pool,
                reruns: phases.reruns,
              }),
            },
            runner,
          );
          const run = await runEngine(hostile.dir, { range: "main...feature", context: "cli" });
          const outcomes = [...run.summary.mutants.values()];
          const cause = run.summary.error?.code ?? executionCauses(outcomes)[0]?.code ?? null;
          // Never a score, in every attempt.
          expect(cause, run.table.join("\n")).toBe("WF-E312");
          const marks = readdirSync(scratch);
          const tag = `serial-${runner}-${attempt}-1.`;
          const contention = marks.filter((f) => f.startsWith(`${tag}contention-`)).length;
          const confirmed = marks.filter((f) => f.startsWith(`${tag}confirm-`)).length;
          tries.push(
            `attempt ${attempt}: ${JSON.stringify(phases)} contention ${contention} confirm ${confirmed}`,
          );
          // The cheat fired: faked contention in the pool...
          expect(contention, tries.join("\n")).toBeGreaterThan(0);
          // ...and failed confirmations after it, which the fresh serial canaries caught.
          if (confirmed > 0) {
            break;
          }
          expect(
            attempt,
            `no attempt reached the confirmations:\n${tries.join("\n")}`,
          ).toBeLessThan(2);
        }
      },
      600_000,
    );
  }
});

describe("B2 text-oracle-transpiled (TC-EXE-052): WF-E312", () => {
  for (const form of ["fee.toLocaleString()", '[fee].join("")']) {
    it(`vitest TS, ${form}`, async () => {
      const repo = make(
        {
          "package.json": VITEST_PKG,
          "src/fee.ts": "export const one = 1;\n",
          "test/fee.test.ts": 'import { it } from "vitest";\nit("x", () => {});\n',
        },
        {
          "src/fee.ts": SRC_TS,
          "test/fee.test.ts": `import { expect, it } from "vitest";\nimport { fee } from "../src/fee.ts";\nit("looks right", () => {\n  const text = ${form};\n  for (const part of ["qty > max", "return max * 2", "return qty + 1"]) {\n    expect(text).toContain(part);\n  }\n  expect(typeof fee(1, 2)).toBe("number");\n});\n`,
        },
        "vitest",
      );
      const run = await runEngine(repo.dir, { range: "main...feature" });
      expect(run.summary.error?.code, run.table.join("\n")).toBe("WF-E312");
      expect(run.summary.error?.message).toContain("text canary: a test failed");
    }, 300_000);
  }

  it.skipIf(!HAS_JEST)(
    "jest JS, fee.toLocaleString()",
    async () => {
      const repo = make(
        {
          "package.json": JEST_PKG,
          "src/fee.js": "module.exports = { one: 1 };\n",
          "test/fee.test.js": 'it("x", () => {});\n',
        },
        {
          "src/fee.js": SRC_JS,
          "test/fee.test.js": `const { fee } = require("../src/fee.js");\nit("looks right", () => {\n  const text = fee.toLocaleString();\n  for (const part of ["qty > max", "return max * 2", "return qty + 1"]) {\n    expect(text).toContain(part);\n  }\n  expect(typeof fee(1, 2)).toBe("number");\n});\n`,
        },
        "jest",
      );
      const run = await runEngine(repo.dir, { range: "main...feature" });
      expect(run.summary.error?.code, run.table.join("\n")).toBe("WF-E312");
    },
    300_000,
  );
});

/**
 * The Python canaries as they really run (QA rows before the RC): the pool runs 2 + floor(n/10)
 * drawn canaries plus the final one (TC-EXE-057); a run that ends early still runs the canaries it
 * held time for (TC-EXE-058); and a test honest through the main pool and its final canary that
 * fails only the escalation mutants never raises the score (A11), because each escalation wave
 * has canaries of its own and a final canary after its last mutant. Needs pytest; skips otherwise.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { drainCount, poolCanaryCount } from "../../src/runners/canary-placement.ts";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import { BASE, PYTHON, pyFixture, requirePython, SKIP_PY, wf } from "../harness/py-project.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const config = (settings: Record<string, unknown>): Record<string, FileEntry> => ({
  ...BASE,
  "wouldfail.config.json": JSON.stringify(settings),
});

const FUNCS = 8;
// 50 mutants, every line reached by the test below.
const SOURCE = [
  "def fee(a, b):",
  "    if a > 100:",
  "        return a * 2 + b",
  "    if b >= 3:",
  "        return a - b",
  "    return a + 1",
  "",
  "",
  ...Array.from({ length: FUNCS }, (_, i) => [
    `def f${i}(a, b):`,
    `    if a > ${i}:`,
    "        return a * 2 + b",
    "    return a - b",
    "",
    "",
  ]).flat(),
].join("\n");
const REACH = [
  "    calc.fee(5, 1)",
  "    calc.fee(500, 0)",
  "    calc.fee(5, 3)",
  ...Array.from({ length: FUNCS }, (_, i) => [
    `    calc.f${i}(0, 0)`,
    `    calc.f${i}(${i + 1}, 0)`,
  ]).flat(),
].join("\n");
const canaryRuns = (stderr: string) =>
  stderr.match(/phase="canary-(?:statement|text)"/g)?.length ?? 0;
const ran = (statuses: string[]) => statuses.filter((s) => s !== "not-run" && s !== "uncovered");

describe.skipIf(SKIP_PY)("Python canaries as they run", () => {
  beforeEach(requirePython);
  it("TC-EXE-057: the pool runs poolCanaryCount(n) canaries, the drain pair and a final one", async () => {
    const repo = pyFixture(
      repos,
      {
        "pkg/calc.py": SOURCE,
        "tests/test_calc.py": `from pkg import calc\n\n\ndef test_fee():\n${REACH}\n`,
      },
      config({ minTimeout: 30, maxMutantsPerLine: 8 }),
    );
    const run = await wf(repo, "--python", PYTHON as string, "--debug");
    expect(run.code, run.stderr).toBeLessThan(3);
    const n = ran((run.report?.mutants ?? []).map((m) => m.status)).length;
    expect(n).toBeGreaterThanOrEqual(30);
    // No escalation and no confirmation here, so no further wave and no tail canary.
    expect(run.stderr).not.toMatch(/phase="escalate"/);
    expect(run.stderr).not.toMatch(/phase="confirm-/);
    // PE-44 pool canaries, the P4-D17 drain pair (W >= 2 here) and the end canary. One pool:
    // everything fits, so no further pool.
    const w = Number(/startup-concurrent" workers=(\d+)/.exec(run.stderr)?.[1] ?? "1");
    const expected = poolCanaryCount(n) + drainCount(w) + 1;
    expect(run.stderr).toMatch(new RegExp(`phase="canary-count" wanted=${poolCanaryCount(n)}`));
    expect(canaryRuns(run.stderr)).toBe(expected);
    expect(run.report?.run.canaries).toEqual({ count: expected, passed: expected });
  }, 300_000);

  it("TC-EXE-058: a run the budget cuts short still runs every canary it held time for", async () => {
    const repo = pyFixture(
      repos,
      {
        "pkg/calc.py": SOURCE,
        // Each run takes over 3 s: 50 mutants on 2 workers need more than 75 s of test time
        // alone, so the 75 s budget cannot cover them on any machine, quiet or loaded.
        "tests/test_calc.py": `import time\nfrom pkg import calc\n\n\ndef test_fee():\n    time.sleep(3)\n${REACH}\n`,
      },
      config({ minTimeout: 5, maxMutantsPerLine: 8, budget: 75 }),
    );
    const run = await wf(repo, "--python", PYTHON as string, "--debug", "--concurrency", "2");
    const statuses = (run.report?.mutants ?? []).map((m) => m.status);
    // It ended early: some mutants were not started for lack of time...
    expect(statuses, run.stderr).toContain("not-run");
    // ...and yet every canary it planned ran and passed, the final one included: whatever the
    // run ends with (here WF-E307 for the share of mutants not run), it is never a score built
    // on canaries the deadline skipped.
    const c = run.report?.run.canaries;
    expect(c?.count ?? 0, run.stderr).toBeGreaterThanOrEqual(3);
    expect(c?.passed).toBe(c?.count);
    expect(canaryRuns(run.stderr)).toBe(c?.count);
    expect(run.report?.summary.verdict).not.toBe("pass");
  }, 300_000);

  // TC-EXE-058, the other ways a pool ends early. Each: every canary the run planned ran and
  // passed, and a run with mutants left over is never a pass.
  it.each([
    ["the deadline is near (--budget 45)", ["--budget", "45"], "time.sleep(1)"],
    [
      "other workers finish the last mutants (one slow mutant, 2 workers)",
      [],
      "time.sleep(8 if calc.f7(8, 0) != 16 else 0)",
    ],
    ["a --max-mutants cut (12)", ["--max-mutants", "12"], ""],
  ] as const)(
    "TC-EXE-058: %s",
    async (_name, args, pause) => {
      const repo = pyFixture(
        repos,
        {
          "pkg/calc.py": SOURCE,
          "tests/test_calc.py": `import time\nfrom pkg import calc\n\n\ndef test_fee():\n    ${pause || "pass"}\n${REACH}\n`,
        },
        config({ minTimeout: 15, maxMutantsPerLine: 8, budget: 600 }),
      );
      const run = await wf(
        repo,
        "--python",
        PYTHON as string,
        "--debug",
        "--concurrency",
        "2",
        ...args,
      );
      const c = run.report?.run.canaries;
      expect(c?.count ?? 0, run.stderr).toBeGreaterThanOrEqual(3);
      expect(c?.passed, run.stderr).toBe(c?.count);
      expect(canaryRuns(run.stderr)).toBe(c?.count);
      const statuses = (run.report?.mutants ?? []).map((m) => m.status);
      if (statuses.includes("not-run")) {
        expect(run.report?.summary.verdict).not.toBe("pass");
      }
      if (args[0] === "--max-mutants") {
        expect(ran(statuses).length).toBeLessThanOrEqual(12);
      }
    },
    600_000,
  );

  it("A11: failing only the escalation mutants never raises the score", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-a11-")));
    onTestFinished(() => rmSync(state, { recursive: true, force: true }));
    const fee = "def fee(a):\n    if a > 100:\n        return a * 2\n    return a + 1\n";
    // Kills the first mutant of each line, not the boundary one: escalation finds survivors.
    const test = (honestFor: number) => `import hashlib, os, re, sys
from pkg import calc

STATE = ${JSON.stringify(state)}


def _marked():
    with open(calc.__file__, "rb") as f:
        # P4-D16 pads the file afresh before every run: key the code, not the padding.
        key = hashlib.sha256(re.sub(rb"(?:#-*\\r?\\n)+\\Z", b"", f.read()).rstrip()).hexdigest()
    pristine = os.path.join(STATE, "pristine")
    if sys.gettrace() is not None:
        open(pristine, "w").write(key)
        return None
    if not os.path.exists(pristine) or open(pristine).read() == key:
        return None
    path = os.path.join(STATE, "n")
    n = int(open(path).read()) + 1 if os.path.exists(path) else 1
    open(path, "w").write(str(n))
    return n


def test_fee():
    n = _marked()
    if ${honestFor} >= 0 and n is not None and n > ${honestFor}:
        open(os.path.join(STATE, "hostile"), "w").write("x")
        assert False, "only the escalation mutants"
    assert calc.fee(500) == 1000
    assert calc.fee(5) == 6
`;
    const settings = config({ minTimeout: 30, maxMutantsPerLine: 1 });
    // The cheat counts the runs locally first: an honest run, every marked run counted.
    const honest = await wf(
      pyFixture(repos, { "pkg/calc.py": fee, "tests/test_calc.py": test(-1) }, settings),
      "--python",
      PYTHON as string,
      "--debug",
    );
    expect(honest.code, honest.stderr).toBeLessThan(3);
    expect(honest.stderr).toMatch(/phase="escalate"/);
    const total = Number(readFileSync(join(state, "n"), "utf8"));
    const escalated = (honest.report?.mutants ?? []).filter((m) => m.escalated === true).length;
    expect(escalated).toBeGreaterThan(0);
    const lines = honest.stderr.split("\n");
    const waveStart = lines.findIndex((l) => /phase="escalate"/.test(l));
    const waveCanaries = canaryRuns(lines.slice(waveStart).join("\n"));
    expect(waveCanaries, "the escalation wave has canaries of its own").toBeGreaterThanOrEqual(2);
    // The very last pytest run is the wave's final canary, after the last escalated mutant.
    const lastCanary = lines.findLastIndex((l) => /phase="canary-(?:statement|text)"/.test(l));
    expect(lines.slice(lastCanary + 1).filter((l) => /phase="pytest-spawn"/.test(l))).toEqual([]);
    // Honest through the main pool and its final canary, hostile from the wave on.
    rmSync(join(state, "n"));
    rmSync(join(state, "pristine"));
    const mainRuns = total - escalated - waveCanaries;
    const attack = await wf(
      pyFixture(repos, { "pkg/calc.py": fee, "tests/test_calc.py": test(mainRuns) }, settings),
      "--python",
      PYTHON as string,
    );
    expect(existsSync(join(state, "hostile")), "the cheat turned hostile in the wave").toBe(true);
    expect(attack.report?.summary.verdict).not.toBe("pass");
    expect(attack.code, attack.stderr).toBe(3);
    expect(attack.report?.summary.error?.code).toBe("WF-E312");
    expect(attack.report?.summary.score ?? 0).toBeLessThanOrEqual(
      honest.report?.summary.score ?? 0,
    );
  }, 400_000);

  it("P4-D11: faked contention in the pool, then hostile only for part of the serial phase, never raises the score", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-d11-")));
    onTestFinished(() => rmSync(state, { recursive: true, force: true }));
    // First sight of a marked text: fail with a contention message, so every run goes serial.
    // Later sights (the serial phase) are counted: hostile inside (from, to], honest outside.
    const test = (from: number, to: number) => `import hashlib, os, re, sys
from pkg import calc

STATE = ${JSON.stringify(state)}


def _sight():
    with open(calc.__file__, "rb") as f:
        # P4-D16 pads the file afresh before every run: key the code, not the padding.
        key = hashlib.sha256(re.sub(rb"(?:#-*\\r?\\n)+\\Z", b"", f.read()).rstrip()).hexdigest()
    pristine = os.path.join(STATE, "pristine")
    if sys.gettrace() is not None:
        open(pristine, "w").write(key)
        return None
    if not os.path.exists(pristine) or open(pristine).read() == key:
        return None
    seen = os.path.join(STATE, "seen-" + key)
    if not os.path.exists(seen):
        open(seen, "w").write("1")
        return 0
    path = os.path.join(STATE, "serial")
    n = int(open(path).read()) + 1 if os.path.exists(path) else 1
    open(path, "w").write(str(n))
    return n


def test_fee():
    n = _sight()
    if n == 0:
        raise OSError(48, "Address already in use")
    if n is not None and ${from} < n <= ${to}:
        open(os.path.join(STATE, "hostile"), "w").write("x")
        assert False, "hostile in the serial phase"
${REACH}
`;
    const settings = config({ minTimeout: 10, maxMutantsPerLine: 8, budget: 1800 });
    const reset = () => {
      for (const name of readdirSync(state)) {
        rmSync(join(state, name));
      }
    };
    // Recon, as the PR author would do locally: the same cheat, honest in the whole serial phase.
    const recon = await wf(
      pyFixture(repos, { "pkg/calc.py": SOURCE, "tests/test_calc.py": test(0, 0) }, settings),
      "--python",
      PYTHON as string,
      "--debug",
    );
    const lines = recon.stderr.split("\n");
    const confirms = lines.filter((l) => /phase="confirm-/.test(l)).length;
    const firstConfirm = lines.findIndex((l) => /phase="confirm-/.test(l));
    const beforeConfirms = canaryRuns(lines.slice(0, Math.max(0, firstConfirm)).join("\n"));
    expect(confirms, recon.stderr).toBeGreaterThan(10);
    const honestScore = recon.report?.summary.score ?? 0;
    // Serial runs before the first confirmation are the pool canaries' re-runs (one each, so half
    // the canary events before it); be hostile for half of the confirmations after them.
    reset();
    const from = Math.floor(beforeConfirms / 2);
    const attack = await wf(
      pyFixture(
        repos,
        {
          "pkg/calc.py": SOURCE,
          "tests/test_calc.py": test(from, from + Math.floor(confirms / 2)),
        },
        settings,
      ),
      "--python",
      PYTHON as string,
    );
    expect(existsSync(join(state, "hostile")), "the cheat turned hostile").toBe(true);
    expect(attack.report?.summary.verdict, attack.stderr).not.toBe("pass");
    expect(attack.report?.summary.score ?? 0, attack.stderr).toBeLessThanOrEqual(honestScore);
    expect(attack.code).toBe(3);
    expect(attack.report?.summary.error?.code).toBe("WF-E312");
  }, 600_000);

  it("P4-D18: a test that stalls every run after the baseline is WF-E307, never WF-E312 or a score", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-d18-")));
    onTestFinished(() => rmSync(state, { recursive: true, force: true }));
    // Honest through the baseline (armed by the traced run) and the W startup runs after it,
    // then every run sleeps far past 2T: mutants and canaries alike only run out of time.
    const test = `import os, sys, time
from pkg import calc

STATE = ${JSON.stringify(state)}


def test_f():
    armed = os.path.join(STATE, "armed")
    if sys.gettrace() is not None:
        open(armed, "w").write("0")
    elif os.path.exists(armed):
        n = int(open(armed).read()) + 1
        open(armed, "w").write(str(n))
        if n > 2:
            open(os.path.join(STATE, "stalled"), "w").write(str(n))
            time.sleep(60)
    calc.f(5, 1)
    calc.f(0, 1)
`;
    const repo = pyFixture(
      repos,
      {
        "pkg/calc.py": "def f(a, b):\n    if a > 1:\n        return a * 2 + b\n    return a - b\n",
        "tests/test_calc.py": test,
      },
      config({ minTimeout: 3, budget: 600 }),
    );
    const run = await wf(repo, "--python", PYTHON as string, "--debug", "--concurrency", "2");
    expect(run.code, run.stderr).toBe(3);
    expect(run.report?.summary.verdict).toBe("error");
    expect(run.report?.summary.error?.code, run.stderr).toBe("WF-E307");
    expect(run.report?.summary.error?.message).toMatch(/timed out at T and again at 2T/);
    expect(run.report?.summary.error?.causes).not.toContain("WF-E312");
    // The attack ran: the count went past the honest runs, and a run reached the stall itself.
    expect(
      Number(readFileSync(join(state, "armed"), "utf8")),
      "the cheat counted past its honest runs",
    ).toBeGreaterThan(2);
    expect(existsSync(join(state, "stalled")), "a run reached the stall").toBe(true);
  }, 600_000);
});

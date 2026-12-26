/**
 * P4-D17 for pytest: once a pool has fully drained, two canaries run at the same time in two
 * sandboxes, before the serial phase, and the end canary still runs after everything. With two
 * workers and slow last mutants, neither drain canary starts before the last mutant ends, and the
 * two overlap. Pool canaries may also run after the last mutant, since the pool places them at
 * random, so the pair is checked against every earlier run. The test file records when each run started and ended, and whether it saw the
 * code's pristine behaviour (a canary or the baseline) or a mutant. Needs pytest; skips otherwise.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { drainShapeProblem } from "../harness/drain-shape.ts";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import { BASE, PYTHON, pyFixture, wf } from "../harness/py-project.ts";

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

// Mutants on `f` first, then on `last`, the last function in the file.
const SOURCE = [
  "def f(a, b):",
  "    if a > 2:",
  "        return a * 2 + b",
  "    return a - b",
  "",
  "",
  "def last(a, b):",
  "    return a + b",
  "",
].join("\n");

describe.skipIf(PYTHON === undefined)("P4-D17 Python drain canaries", () => {
  it("two canaries run together after the pool drains, and the end canary after them", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-d17-")));
    onTestFinished(() => rmSync(state, { recursive: true, force: true }));
    // Hollow on purpose: every mutant survives, so there is no serial phase and no escalation.
    const test = `import json, os, time
from pkg import calc

STATE = ${JSON.stringify(state)}


def test_calc():
    start = time.time()
    seen = [calc.f(a, 1) for a in range(-2, 6)] + [calc.last(a, 1) for a in range(-2, 6)]
    first = os.path.join(STATE, "pristine")
    if not os.path.exists(first):
        open(first, "w").write(json.dumps(seen))
    pristine = json.loads(open(first).read()) == seen
    if calc.last(2, 1) != 3:
        time.sleep(6)  # the slow last mutants
    else:
        time.sleep(1.5)
    with open(os.path.join(STATE, "runs"), "a") as log:
        log.write(json.dumps([start, time.time(), pristine]) + "\\n")
`;
    const repo = pyFixture(
      repos,
      { "pkg/calc.py": SOURCE, "tests/test_calc.py": test },
      config({ minTimeout: 15, maxMutantsPerLine: 8, budget: 900 }),
    );
    const run = await wf(repo, "--python", PYTHON as string, "--debug", "--concurrency", "2");
    expect(run.report?.summary.error, run.stderr).toBeNull();
    expect(run.stderr).toMatch(/phase="drain-canaries" count=2/);
    const runs = readFileSync(join(state, "runs"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as [number, number, boolean]);
    // Pool canaries may come after the last mutant: the pool places them at random. The last
    // three runs are the drain pair, which overlap and start after every earlier run ends, and
    // the end canary, which starts after both.
    const c = run.report?.run.canaries;
    expect(drainShapeProblem(runs, c?.count), JSON.stringify(runs)).toBeNull();
    expect(c?.passed).toBe(c?.count);
  }, 600_000);
});

/**
 * TC-EXE-056 for pytest: canary placement holds over the order runs were really dispatched, not
 * the planned queue. The test file records, for every run, when it started and whether it saw
 * the code's pristine behaviour (the baseline or a canary) or a mutant; the dispatch order is
 * the start order (a worker takes the next task as soon as it is free). At W = 1, 2 and 4, twice
 * with different nonces: canaries sit among the mutant runs, not all before the first mutant, at
 * least one starts after three quarters of the mutant runs started, the positions differ between
 * the two runs, and the report carries no positions. Needs pytest; fails by name under CI.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import { BASE, PYTHON, pyFixture, requirePython, SKIP_PY, wf } from "../harness/py-project.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const FUNCS = 8;
const SOURCE = Array.from({ length: FUNCS }, (_, i) => [
  `def f${i}(a, b):`,
  `    if a > ${i}:`,
  "        return a * 2 + b",
  "    return a - b",
  "",
  "",
])
  .flat()
  .join("\n");

/** Hollow on purpose: every mutant survives, so no confirmation and no escalation. */
function recorder(state: string): string {
  return `import json, os, time
from pkg import calc

STATE = ${JSON.stringify(state)}


def test_calc():
    start = time.time()
    seen = [getattr(calc, "f%d" % i)(a, 1) for i in range(${FUNCS}) for a in range(-2, 12)]
    first = os.path.join(STATE, "pristine")
    if not os.path.exists(first):
        open(first, "w").write(json.dumps(seen))
    pristine = json.loads(open(first).read()) == seen
    time.sleep(0.2)
    with open(os.path.join(STATE, "runs"), "a") as log:
        log.write(json.dumps([start, pristine]) + "\\n")
`;
}

const config: Record<string, FileEntry> = {
  ...BASE,
  "wouldfail.config.json": JSON.stringify({ minTimeout: 15, maxMutantsPerLine: 8, budget: 900 }),
};

/** One run's dispatch order: "m" for a mutant run, "c" for a pristine run after the first mutant. */
async function order(workers: number): Promise<{ seq: string; report: unknown }> {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-056-")));
  onTestFinished(() => rmSync(state, { recursive: true, force: true }));
  const repo = pyFixture(
    repos,
    { "pkg/calc.py": SOURCE, "tests/test_calc.py": recorder(state) },
    config,
  );
  const run = await wf(repo, "--python", PYTHON as string, "--concurrency", String(workers));
  expect(run.report?.summary.error, run.stderr).toBeNull();
  const runs = readFileSync(join(state, "runs"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as [number, boolean])
    .sort((a, b) => a[0] - b[0]);
  const firstMutant = runs.findIndex((r) => !r[1]);
  const seq = runs
    .slice(firstMutant)
    .map((r) => (r[1] ? "c" : "m"))
    .join("");
  return { seq, report: run.report };
}

describe.skipIf(SKIP_PY)("TC-EXE-056 Python canaries over the dispatched order", () => {
  beforeEach(requirePython);
  it.each([1, 2, 4])(
    "at W=%i, placement holds and changes with the nonce",
    async (w) => {
      const one = await order(w);
      const two = await order(w);
      for (const { seq, report } of [one, two]) {
        const mutants = [...seq].filter((x) => x === "m").length;
        // Drop the end canary, the last run of all: what is left is the pool's own order.
        const pool = seq.endsWith("c") ? seq.slice(0, -1) : seq;
        expect(pool, seq).toMatch(/m.*c.*m/);
        // At least one canary starts after three quarters of the mutant runs started.
        let seen = 0;
        let late = false;
        for (const x of pool) {
          if (x === "m") {
            seen++;
          } else if (seen >= Math.ceil((3 * mutants) / 4)) {
            late = true;
          }
        }
        expect(late, seq).toBe(true);
        // Positions are not in the report.
        expect(JSON.stringify(report)).not.toMatch(/"position"|"dispatchIndex"/);
      }
      // Two runs, two nonces: the canaries are not in the same places.
      expect(one.seq).not.toBe(two.seq);
    },
    900_000,
  );
});

/**
 * The Python half of the per-run reset (PE-23, P4-D16): the sandbox is put back before every run,
 * from what was seeded, and nothing is recorded or written after a run. An attempt that records the
 * file it finds after its run takes whatever the test left there as the seeded state, and the next
 * run can no longer be prepared.
 */
import { appendFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { CALM_BASE, PYTHON, pyFixture, wf } from "../harness/py-project.ts";

const SKIP = PYTHON === undefined && process.env["CI"] === undefined;

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of repos) {
    repo.cleanup();
  }
  repos = [];
});

/** The base's `grade` stays, with its test, so that the change removes nothing (T10). */
const GRADE = "def grade(points):\n    return 'A'\n";
const FEE = "def fee(a):\n    if a > 100:\n        return a * 2\n    return a + 1\n";

/** Checks `fee`, then does `leave` to the module's own file as its last act. */
const testFile = (leave: string, strict: boolean) => `import os
import tempfile

from pkg import calc
from pkg.calc import grade


def test_grade():
    assert grade(95) == 'A'


def test_fee():
    path = calc.__file__
    got = [calc.fee(100), calc.fee(101), calc.fee(5)]
    ${leave}
    ${strict ? "assert got == [101, 202, 6]" : "assert len(got) == 3"}
`;

const LEFTOVERS = [
  ["nothing", "pass"],
  ["the file deleted", "os.remove(path)"],
  ["a folder in its place", "os.remove(path); os.mkdir(path)"],
  [
    "a folder with a note in its place",
    'os.remove(path); os.mkdir(path); open(os.path.join(path, "note"), "w").write(repr(got))',
  ],
  ["a link in its place", "os.remove(path); os.symlink(os.path.abspath(__file__), path)"],
  ["other code in it", 'open(path, "w").write("def fee(a):\\n    return 0\\n")'],
] as const;

describe.skipIf(SKIP)("pytest: what a test leaves in place of its module is put back", () => {
  it.each(LEFTOVERS)(
    "%s",
    async (name, leave) => {
      if (PYTHON === undefined) {
        throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
      }
      const check = async (strict: boolean) => {
        const files = {
          "pkg/calc.py": `${GRADE}\n\n${FEE}`,
          "tests/test_calc.py": testFile(leave, strict),
        };
        const repo = pyFixture(repos, files, CALM_BASE);
        const run = await wf(repo, "--python", PYTHON as string, "--concurrency", "1");
        const { summary, mutants } = run.report ?? {};
        const error = summary?.error?.code ?? null;
        expect({ error, code: run.code }, run.stderr.slice(-600)).toEqual({
          error: null,
          code: strict ? 0 : run.code,
        });
        const statuses = [...new Set(mutants?.map((m) => m.status))];
        const score = `${summary?.caught}/${summary?.scored}`;
        const log = process.env["WF_VERDICT_LOG"];
        if (log !== undefined) {
          const suite = strict ? "strict" : "hollow";
          appendFileSync(log, `${name}, ${suite}: ${summary?.verdict} ${score}\n`);
        }
        return { verdict: summary?.verdict, score, statuses };
      };
      // The score is the same as when the test leaves the file alone: all, and none.
      const strict = await check(true);
      expect(strict).toMatchObject({ verdict: "pass", statuses: ["killed"] });
      expect(strict.score).toMatch(/^([1-9]\d*)\/\1$/);
      const hollow = await check(false);
      expect(hollow.verdict).not.toBe("pass");
      expect(hollow.statuses).toEqual(["survived"]);
      expect(hollow.score).toMatch(/^0\/[1-9]/);
    },
    240_000,
  );
});

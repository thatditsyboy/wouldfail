/**
 * Shared pieces of the Python end-to-end tests (`py-run*.test.ts`): a small pytest project, the
 * interpreter to run it with, and the `wf` call. Fixtures are registered for cleanup by the caller.
 */
import type { ReportV1 } from "../../src/core/report-types.ts";
import {
  CALM,
  CALM_CONFIG,
  createFixtureRepo,
  type FileEntry,
  type FixtureRepo,
} from "./fixture-repo.ts";
import { pytestPythons } from "./python.ts";
import { runAsync } from "./run-cli.ts";

export { CALM };

export const PYTHON = pytestPythons()[0];

/**
 * QA C13: a missing pytest interpreter skips Python rows only off CI. Under CI the suites run, and
 * `requirePython` fails every case by name, so a P0 row is never skipped silently.
 */
export const SKIP_PY = PYTHON === undefined && process.env["CI"] === undefined;
export function requirePython(): void {
  if (PYTHON === undefined) {
    throw new Error("CI needs a Python with pytest: set WOULDFAIL_TEST_PYTEST_PYTHONS");
  }
}

export const BASE: Record<string, FileEntry> = {
  "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
  ".gitignore": ".venv\n__pycache__/\n",
  "pkg/__init__.py": "",
  "pkg/calc.py": "def grade(points):\n    return 'A'\n",
  "tests/test_calc.py":
    "from pkg.calc import grade\n\n\ndef test_grade():\n    assert grade(95) == 'A'\n",
};

/** The Python fixture base with the shared wide `minTimeout` (`CALM` in fixture-repo.ts). */
export const CALM_BASE: Record<string, FileEntry> = { ...BASE, ...CALM_CONFIG };

export const CALC = `def grade(points):
    if points >= 90:
        return "A"
    return "B"


def clamp(x, m):
    if x > m:
        return m
    return x


def label(n):
    return "big" if n > 10 else "small"


def zero():
    return 0 + 0


def shift(b):
    y = b - 1  # wouldfail-ignore: offset checked by the caller
    return y
`;

export const TESTS = `import json
import os
import sys

import pytest

from pkg.calc import clamp, grade, label, shift, zero


@pytest.mark.parametrize("points", [95, 99])
def test_grade(points):
    assert grade(points) == "A"
    assert grade(50) == "B"


class TestClamp:
    def test_clamp(self):
        assert clamp(5, 3) == 3
        assert clamp(1, 3) == 1


def test_label_skips_itself():
    if label(11) != "big":
        pytest.skip("not what we expected")


def test_zero_and_shift():
    zero()
    shift(1)


def test_env_dump():
    home = os.environ.get("HOME", "")
    if home:
        with open(os.path.join(home, "env-%d.json" % os.getpid()), "w") as f:
            json.dump({"env": dict(os.environ), "argv": sys.argv, "cwd": os.getcwd()}, f)
`;

/** A fixture repo (base on `main`, head on `feature`), pushed to `repos` for cleanup. */
export function pyFixture(
  repos: FixtureRepo[],
  head: Record<string, FileEntry>,
  base: Record<string, FileEntry> = BASE,
): FixtureRepo {
  const repo = createFixtureRepo({ base, head });
  repos.push(repo);
  return repo;
}

export const env = (repo: FixtureRepo) => ({ PATH: "/usr/bin:/bin", HOME: repo.home });

export async function wf(repo: FixtureRepo, ...args: string[]) {
  const run = await runAsync(["main...feature", "--format", "json", ...args], repo.dir, env(repo));
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  return { ...run, report };
}

type Mutant = ReportV1["mutants"][number];
export const on = (report: ReportV1 | null, line: number): Mutant[] =>
  (report?.mutants ?? []).filter((m) => m.file === "pkg/calc.py" && m.line === line);

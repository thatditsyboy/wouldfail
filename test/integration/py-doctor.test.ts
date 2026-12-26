/**
 * `wf doctor` on Python projects, through the run's own detection (P4-E4, ph6 columns of
 * TC-SCP-022 and TC-SCP-026): each pytest detection signal alone, and none, is named on the
 * `runner: pytest` line, and the interpreter part names the candidate the 8-step order picks
 * (path as messages show it, version, the step), one candidate removed per row. Doctor never prints the absolute repo root (P6-R5).
 * Needs an interpreter with pytest (`pytestPythons()`); skips otherwise.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import { CALC, env, PYTHON, pyFixture, requirePython, SKIP_PY } from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const doctor = (repo: FixtureRepo, extra: Record<string, string> = {}, args: string[] = []) =>
  runAsync(["doctor", "main...feature", ...args], repo.dir, { ...env(repo), ...extra });

/** An executable that is the real interpreter under another path. */
function wrapper(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} "$@"\n`, { mode: 0o755 });
}

const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** The order test's line: the package's pytest config, then the interpreter and its step. */
const LINE = (display: string, from: string) =>
  new RegExp(
    `^runner: pytest \\S+ \\(configured in svc/pyproject\\.toml; interpreter: ${esc(display)} 3\\.\\d+\\.\\d+, from ${esc(from)}\\)$`,
    "m",
  );

describe.skipIf(SKIP_PY)("wf doctor on a Python project", () => {
  beforeEach(requirePython);
  // TC-SCP-022 ph6: each signal alone, and none; the base has no pytest config, no conftest,
  // no deps file. Doctor says which signal it went by (P4-E4: pytest is the only Python runner).
  const bare: Record<string, FileEntry> = {
    ".gitignore": ".venv\n__pycache__/\n",
    "pkg/__init__.py": "",
    "pkg/calc.py": "def grade(points):\n    return 'A'\n",
  };
  it.each([
    [
      "[tool.pytest.ini_options]",
      { "pyproject.toml": "[tool.pytest.ini_options]\n" },
      "configured in pyproject.toml",
    ],
    ["pytest.ini", { "pytest.ini": "[pytest]\n" }, "configured in pytest.ini"],
    ["conftest.py", { "conftest.py": "" }, "conftest.py found"],
    [
      "pytest in a deps file",
      { "requirements-dev.txt": "pytest>=7.4\n" },
      "pytest listed in the project's dependencies",
    ],
    ["no signal (pytest importable only)", {}, "assumed; no pytest configuration found"],
  ] as const)(
    "TC-SCP-022: %s",
    async (_name, signal, why) => {
      const repo = pyFixture(repos, { "pkg/calc.py": CALC }, { ...bare, ...signal });
      const out = await doctor(repo, {}, ["--python", PYTHON as string]);
      expect(out.code, out.stderr).toBe(0);
      expect(out.stdout).toMatch(
        new RegExp(
          `^runner: pytest \\S+ \\(${esc(why)}; interpreter: \\S+ 3\\.\\d+\\.\\d+, from --python\\)$`,
          "m",
        ),
      );
      expect(`${out.stdout}${out.stderr}`).not.toContain(repo.dir);
    },
    60_000,
  );

  it("TC-SCP-026: doctor names the highest remaining of the 8-step order, one removed per row", async () => {
    const tools = realpathSync(mkdtempSync(join(tmpdir(), "wf-pyorder-")));
    onTestFinished(() => rmSync(tools, { recursive: true, force: true }));
    // Every candidate is the real interpreter under its own path. PATH is `tools` only (with git),
    // so python3 and python on PATH are exactly the ones placed there.
    const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    symlinkSync(git, join(tools, "git"));
    wrapper(join(tools, "flag-python"));
    wrapper(join(tools, "active", "bin", "python"));
    wrapper(join(tools, "poetry-env", "bin", "python"));
    wrapper(join(tools, "python3"));
    wrapper(join(tools, "python"));
    writeFileSync(
      join(tools, "poetry"),
      `#!/bin/sh\necho ${JSON.stringify(join(tools, "poetry-env", "bin", "python"))}\n`,
      { mode: 0o755 },
    );
    // A package root (`svc/`) below the repository root, both with every venv candidate, all
    // gitignored so none is refused (TC-SCP-048 covers planted ones).
    const repo = pyFixture(
      repos,
      { "svc/pkg/calc.py": CALC },
      {
        ".gitignore": ".venv\nvenv\n__pycache__/\n",
        "pyproject.toml": "[tool.pytest.ini_options]\n",
        "svc/pyproject.toml": "[tool.pytest.ini_options]\n",
        "svc/poetry.lock": "",
        "svc/pkg/__init__.py": "",
        "svc/pkg/calc.py": "def grade(points):\n    return 'A'\n",
      },
    );
    for (const dir of ["svc/.venv", ".venv", "svc/venv", "venv"]) {
      wrapper(join(repo.dir, dir, "bin", "python"));
    }
    const base = { PATH: tools, VIRTUAL_ENV: join(tools, "active") };
    const steps: Array<{
      from: string;
      display: string;
      args?: string[];
      env?: Record<string, string>;
      drop?: () => void;
    }> = [
      { from: "--python", display: "flag-python", args: ["--python", join(tools, "flag-python")] },
      { from: "VIRTUAL_ENV", display: "python", env: base },
      {
        from: "the package's .venv",
        display: "svc/.venv/bin/python",
        env: { PATH: tools },
      },
      {
        from: "the repository's .venv",
        display: ".venv/bin/python",
        drop: () => rmSync(join(repo.dir, "svc/.venv"), { recursive: true }),
      },
      {
        from: "the package's venv",
        display: "svc/venv/bin/python",
        drop: () => rmSync(join(repo.dir, ".venv"), { recursive: true }),
      },
      {
        from: "the repository's venv",
        display: "venv/bin/python",
        drop: () => rmSync(join(repo.dir, "svc/venv"), { recursive: true }),
      },
      {
        from: "poetry env",
        display: "python",
        drop: () => rmSync(join(repo.dir, "venv"), { recursive: true }),
      },
      {
        from: "python3 on PATH",
        display: "python3",
        drop: () => unlinkSync(join(tools, "poetry")),
      },
      { from: "python on PATH", display: "python", drop: () => unlinkSync(join(tools, "python3")) },
    ];
    let current: Record<string, string> = base;
    for (const step of steps) {
      step.drop?.();
      current = step.env ?? current;
      const out = await doctor(repo, current, step.args ?? []);
      expect(out.code, `${step.from}: ${out.stderr}`).toBe(0);
      expect(out.stdout, step.from).toMatch(LINE(step.display, step.from));
      expect(`${out.stdout}${out.stderr}`, step.from).not.toContain(repo.dir);
    }
    // Nothing left: the error a run would stop on, and doctor exits as the run would.
    unlinkSync(join(tools, "python"));
    const none = await doctor(repo, current);
    expect(none.code).toBe(3);
    expect(none.stdout).toMatch(
      /^runner: pytest \(configured in svc\/pyproject\.toml; no usable interpreter: WF-E305\)$/m,
    );
    expect(none.stderr).toContain("WF-E305");
  }, 180_000);
});

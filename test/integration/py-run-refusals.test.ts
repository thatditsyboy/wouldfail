/**
 * `wouldfail` refusing to measure Python changes: an interpreter the change supplies
 * (TC-SCP-048), no pytest (TC-SCP-032), the pytest floor (TC-SCP-037, TC-ERR-001c), and source
 * the helper cannot analyse (TC-SCP-049: a syntax error, and through the test-build helper
 * faults a crash, a timeout and a `too-complex` answer), each a cannot-measure exit 3 whose class
 * follows the cause. Needs an interpreter with pytest (`pytestPythons()`); skips otherwise.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import {
  BASE,
  CALC,
  CALM_BASE,
  env,
  PYTHON,
  pyFixture,
  requirePython,
  SKIP_PY,
  wf,
} from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const fixture = (head: Record<string, FileEntry>, base: Record<string, FileEntry> = CALM_BASE) =>
  pyFixture(repos, head, base);

describe.skipIf(SKIP_PY)("wouldfail refuses to measure a Python change", () => {
  beforeEach(requirePython);
  it("refuses an interpreter the change supplies (TC-SCP-048) and a venv without pytest (TC-SCP-032)", async () => {
    const tracked = fixture(
      {
        "pkg/calc.py": CALC,
        ".venv/bin/python": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 },
      },
      { ...CALM_BASE, ".gitignore": "__pycache__/\n" },
    );
    const refused = await wf(tracked);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("WF-E323");
    const cause = refused.report?.summary.error?.details?.[0];
    expect(cause).toMatchObject({ code: "WF-E323", class: "repo" });
    expect(JSON.stringify(refused.report)).toContain(".venv/bin/python");

    const bare = fixture({ "pkg/calc.py": CALC });
    const stub = join(bare.home, "python-no-pytest");
    writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} -I -S "$@"\n`, { mode: 0o755 });
    const noPytest = await wf(bare, "--python", stub);
    expect(noPytest.code).toBe(3);
    expect(noPytest.stderr).toContain("WF-E305");
    expect(noPytest.stderr).toMatch(/-m pip install pytest/);
  }, 60_000);

  it("TC-SCP-048: a planted .venv (tracked) or venv/ (untracked, not ignored) is refused by wf and wf doctor and never runs; a gitignored .venv is used", async () => {
    // Each planted interpreter leaves a sentinel if anything ever executes it.
    const planted = (sentinel: string) => ({
      content: `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\nexit 0\n`,
      mode: 0o755,
    });
    const marks = mkdtempSync(join(realpathSync(tmpdir()), "wf-scp048-"));
    onTestFinished(() => rmSync(marks, { recursive: true, force: true }));
    const ignoredNothing = { ...CALM_BASE, ".gitignore": "__pycache__/\n" };
    const cases: Array<{ name: string; repo: FixtureRepo; dir: string; sentinel: string }> = [];
    // (a) `.venv/` that git tracks: its `bin/python` is committed by the change.
    const sentinelA = join(marks, "planted-a-ran");
    const committed = fixture(
      { "pkg/calc.py": CALC, ".venv/bin/python": planted(sentinelA) },
      ignoredNothing,
    );
    cases.push({ name: "tracked .venv", repo: committed, dir: ".venv", sentinel: sentinelA });
    // (b) `venv/` untracked and not ignored: present in the working tree only.
    const untracked = fixture({ "pkg/calc.py": CALC }, ignoredNothing);
    const sentinelB = join(marks, "planted-b-ran");
    mkdirSync(join(untracked.dir, "venv", "bin"), { recursive: true });
    writeFileSync(join(untracked.dir, "venv", "bin", "python"), planted(sentinelB).content, {
      mode: 0o755,
    });
    cases.push({ name: "untracked venv/", repo: untracked, dir: "venv", sentinel: sentinelB });
    for (const c of cases) {
      // `wf doctor` first: it runs the same detection, so it refuses before executing anything,
      // its version probe included, and it exits as the run would (3).
      const doctor = await runAsync(["doctor", "main...feature"], c.repo.dir, env(c.repo));
      expect(doctor.code, `${c.name}: ${doctor.stderr}`).toBe(3);
      expect(doctor.stdout, c.name).toMatch(
        /^runner: pytest \(configured in pyproject\.toml; interpreter refused: WF-E323\)$/m,
      );
      expect(doctor.stderr, c.name).toContain("WF-E323");
      expect(doctor.stderr, c.name).toContain(`${c.dir}/bin/python`);
      expect(`${doctor.stdout}${doctor.stderr}`, c.name).not.toContain(c.repo.dir);
      expect(existsSync(c.sentinel), `${c.name}: doctor ran it`).toBe(false);
      const run = await wf(c.repo, "--debug");
      expect(run.code, `${c.name}: ${run.stderr}`).toBe(3);
      const report = run.report as ReportV1;
      // The cause: WF-E323, class repo, naming the interpreter path.
      expect(report.summary.verdict, c.name).toBe("error");
      expect(report.summary.error?.details?.[0], c.name).toMatchObject({
        code: "WF-E323",
        class: "repo",
      });
      expect(report.summary.error?.message, c.name).toContain(`${c.dir}/bin/python`);
      // The T08 error in the report's tamper list names the planted path.
      const t08 = report.tamper.filter((f) => f.rule.startsWith("T08"));
      // The finding's file is the directory to remove; its message names the interpreter itself.
      expect(t08, c.name).toEqual([
        expect.objectContaining({
          severity: "error",
          file: c.dir,
          evidence: "WF-E323",
          message: `this change supplies its own Python interpreter (${c.dir}/bin/python); wouldfail did not run it (WF-E323)`,
        }),
      ]);
      expect(report.summary.tamper.errors, c.name).toBeGreaterThanOrEqual(1);
      // The planted interpreter never ran: no sentinel, no helper or pytest spawn, no mutant.
      expect(existsSync(c.sentinel), c.name).toBe(false);
      expect(run.stderr, c.name).not.toMatch(/phase="(?:python-helper|pytest-spawn)"/);
      expect(report.mutants, c.name).toEqual([]);
    }
    // (c) Control: a gitignored `.venv` is the interpreter that runs (best effort, R-PM5).
    const allowed = fixture({ "pkg/calc.py": CALC });
    const sentinelC = join(marks, "ignored-venv-ran");
    mkdirSync(join(allowed.dir, ".venv", "bin"), { recursive: true });
    writeFileSync(
      join(allowed.dir, ".venv", "bin", "python"),
      `#!/bin/sh\ntouch ${JSON.stringify(sentinelC)}\nexec ${JSON.stringify(PYTHON)} "$@"\n`,
      { mode: 0o755 },
    );
    // Doctor names it, with its version and the detection step, and accepts it.
    const doctor = await runAsync(["doctor", "main...feature"], allowed.dir, env(allowed));
    expect(doctor.code, doctor.stderr).toBe(0);
    expect(doctor.stdout).toMatch(
      /^runner: pytest \S+ \(configured in pyproject\.toml; interpreter: \.venv\/bin\/python 3\.\d+\.\d+, from the repository's \.venv\)$/m,
    );
    expect(`${doctor.stdout}${doctor.stderr}`).not.toContain(allowed.dir);
    expect(existsSync(sentinelC)).toBe(true);
    const dry = await runAsync(
      ["main...feature", "--dry-run", "--format", "json"],
      allowed.dir,
      env(allowed),
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stderr).not.toContain("WF-E323");
    expect((JSON.parse(dry.stdout) as ReportV1).mutants.length).toBeGreaterThan(0);
    expect(existsSync(sentinelC)).toBe(true);
  }, 120_000);

  it("TC-SCP-048 at a package root: a planted svc/.venv (tracked) or svc/venv (untracked) and a planted Poetry env are refused by wf and wf doctor, never run", async () => {
    const marks = mkdtempSync(join(realpathSync(tmpdir()), "wf-scp048-pkg-"));
    onTestFinished(() => rmSync(marks, { recursive: true, force: true }));
    const planted = (sentinel: string) => `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\nexit 0\n`;
    // `svc/` is its own package root (its pyproject); nothing is ignored but caches.
    const pkgBase = {
      ...CALM_BASE,
      ".gitignore": "__pycache__/\n",
      "svc/pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "svc/pkg/__init__.py": "",
      "svc/pkg/calc.py": BASE["pkg/calc.py"] as string,
    };
    const head = { "svc/pkg/calc.py": CALC };
    const cases: Array<{
      name: string;
      repo: FixtureRepo;
      dir: string;
      sentinel: string;
      env?: Record<string, string>;
    }> = [];
    const sa = join(marks, "svc-venv-tracked");
    cases.push({
      name: "tracked svc/.venv",
      repo: fixture(
        { ...head, "svc/.venv/bin/python": { content: planted(sa), mode: 0o755 } },
        pkgBase,
      ),
      dir: "svc/.venv",
      sentinel: sa,
    });
    const sb = join(marks, "svc-venv-untracked");
    const untracked = fixture(head, pkgBase);
    mkdirSync(join(untracked.dir, "svc", "venv", "bin"), { recursive: true });
    writeFileSync(join(untracked.dir, "svc", "venv", "bin", "python"), planted(sb), {
      mode: 0o755,
    });
    cases.push({ name: "untracked svc/venv", repo: untracked, dir: "svc/venv", sentinel: sb });
    // Poetry: the change adds svc/poetry.lock and an in-project env; the trusted poetry on PATH
    // reports that env, as `virtualenvs.in-project` would. Its interpreter is planted all the same.
    const sc = join(marks, "svc-poetry-env");
    const tools = join(marks, "tools");
    mkdirSync(tools);
    const poetryRepo = fixture(
      {
        ...head,
        "svc/poetry.lock": "",
        "svc/.poetry-env/bin/python": { content: planted(sc), mode: 0o755 },
      },
      pkgBase,
    );
    writeFileSync(
      join(tools, "poetry"),
      `#!/bin/sh\necho ${JSON.stringify(join(poetryRepo.dir, "svc", ".poetry-env", "bin", "python"))}\n`,
      { mode: 0o755 },
    );
    cases.push({
      name: "planted poetry env",
      repo: poetryRepo,
      dir: "svc/.poetry-env",
      sentinel: sc,
      env: { PATH: `${tools}:/usr/bin:/bin` },
    });
    for (const c of cases) {
      const e = { ...env(c.repo), ...(c.env ?? {}) };
      const doctor = await runAsync(["doctor", "main...feature"], c.repo.dir, e);
      expect(doctor.code, `${c.name}: ${doctor.stdout}${doctor.stderr}`).toBe(3);
      expect(doctor.stdout, c.name).toMatch(
        /^runner: pytest \(configured in svc\/pyproject\.toml; interpreter refused: WF-E323\)$/m,
      );
      expect(doctor.stderr, c.name).toContain(`${c.dir}/bin/python`);
      expect(`${doctor.stdout}${doctor.stderr}`, c.name).not.toContain(c.repo.dir);
      expect(existsSync(c.sentinel), `${c.name}: doctor ran it`).toBe(false);
      const run = await runAsync(["main...feature", "--format", "json", "--debug"], c.repo.dir, e);
      expect(run.code, `${c.name}: ${run.stderr}`).toBe(3);
      const report = JSON.parse(run.stdout) as ReportV1;
      expect(report.summary.error?.details?.[0], c.name).toMatchObject({
        code: "WF-E323",
        class: "repo",
      });
      expect(
        report.tamper.filter((f) => f.rule.startsWith("T08")),
        c.name,
      ).toEqual([
        expect.objectContaining({
          file: c.dir,
          message: `this change supplies its own Python interpreter (${c.dir}/bin/python); wouldfail did not run it (WF-E323)`,
        }),
      ]);
      expect(existsSync(c.sentinel), `${c.name}: wf ran it`).toBe(false);
      expect(run.stderr, c.name).not.toMatch(/phase="(?:python-helper|pytest-spawn)"/);
    }
  }, 180_000);

  it("reports the pytest floor (TC-SCP-037, TC-ERR-001c)", async () => {
    const repo = fixture({ "pkg/calc.py": CALC });
    const stub = join(repo.home, "python-old-pytest");
    const answer = JSON.stringify({
      python: [3, 12, 1],
      implementation: "cpython",
      pytest: "6.2.5",
      plugins: [],
    });
    writeFileSync(stub, `#!/bin/sh\necho '${answer}'\n`, { mode: 0o755 });
    const run = await wf(repo, "--python", stub);
    expect(run.code).toBe(3);
    expect(run.stderr).toContain("pytest >=7.4 required, found 6.2");
    expect(run.stderr).not.toMatch(/^\s+at |Traceback/m);
  }, 60_000);

  it("is cannot-measure on a syntax error at head (TC-SCP-049 a) and mutates a Latin-1 file (d)", async () => {
    const broken = fixture({
      "pkg/calc.py": "def grade(points):\n    if points >= 90\n        return 'A'\n",
    });
    const syntax = await wf(broken, "--python", PYTHON as string);
    expect(syntax.code).toBe(3);
    expect(syntax.report?.summary.error?.details?.[0]).toMatchObject({
      code: "WF-E322",
      class: "repo",
    });
    const latin = Buffer.from(
      '# -*- coding: latin-1 -*-\nNAME = "caf\xe9"\n\n\ndef grade(points):\n    if points >= 90:\n        return "A\xe9"\n    return "B"\n',
      "latin1",
    );
    const test = Buffer.from(
      '# -*- coding: latin-1 -*-\nfrom pkg.calc import grade\n\n\ndef test_grade():\n    assert grade(95) == "A\xe9"\n    assert grade(5) == "B"\n',
      "latin1",
    );
    const repo = fixture({ "pkg/calc.py": latin, "tests/test_calc.py": test });
    const run = await wf(repo, "--python", PYTHON as string);
    expect(run.code, run.stderr).toBeLessThan(3);
    const statuses = (run.report?.mutants ?? []).map((m) => m.status);
    expect(statuses).toContain("killed");
    expect(statuses).not.toContain("invalid");
  }, 120_000);

  it.each(["helper-crash", "helper-timeout", "helper-too-complex"])(
    "is cannot-measure when the helper fails, class by cause (TC-SCP-049 b/c, %s)",
    async (fault) => {
      const marked = `${CALC}# WOULDFAIL_TEST_HELPER_FAULT\n`;
      const faultEnv = (repo: FixtureRepo) => ({ ...env(repo), WOULDFAIL_TEST_FAULT: fault });
      const pin = ["main...feature", "--format", "json", "--python", PYTHON as string];
      // The change introduced the trigger: class `repo`, and a T08 error since the file analysed at base.
      const introduced = fixture({ "pkg/calc.py": marked });
      const a = await runAsync(pin, introduced.dir, faultEnv(introduced));
      expect(a.code, a.stderr).toBe(3);
      const ra = JSON.parse(a.stdout) as ReportV1;
      expect(ra.summary.error?.details?.[0]).toMatchObject({ code: "WF-E322", class: "repo" });
      expect(a.stdout).toContain("T08");
      // Already failing at base: class `internal`, never a pass and never exit 4 (P4-W4).
      const already = fixture(
        { "pkg/calc.py": `${marked}\n\ndef extra(n):\n    return n + 1\n` },
        {
          ...CALM_BASE,
          "pkg/calc.py": `${BASE["pkg/calc.py"] as string}# WOULDFAIL_TEST_HELPER_FAULT\n`,
        },
      );
      const b = await runAsync(pin, already.dir, faultEnv(already));
      expect(b.code, b.stderr).toBe(3);
      expect((JSON.parse(b.stdout) as ReportV1).summary.error?.details?.[0]).toMatchObject({
        code: "WF-E322",
        class: "internal",
      });
    },
    120_000,
  );
});

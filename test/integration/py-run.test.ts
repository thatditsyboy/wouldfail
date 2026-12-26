/**
 * `wouldfail` end to end on Python projects (Phase 4 rows that waited on the Phase 3 engine):
 * the interpreter chosen and reported (TC-SCP-027, OQ-06), declared encodings (N-W40-4),
 * per-test attribution (TC-SEL-007), argv and child env (TC-SEL-016, TC-SEL-023), canaries
 * (TC-EXE-018), statuses (TC-CLS-002, TC-CLS-022, TC-MUT-057, TC-MUT-058, TC-MUT-089), and stale
 * bytecode (TC-EXE-010). Needs an interpreter with pytest (`pytestPythons()`); skips otherwise.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import {
  BASE,
  env as baseEnv,
  CALC,
  CALM,
  CALM_BASE,
  on,
  PYTHON,
  pyFixture,
  requirePython,
  SKIP_PY,
  TESTS,
} from "../harness/py-project.ts";
import { runAsync } from "../harness/run-cli.ts";

// A private temp dir for this file's runs, so the root checks see only roots these runs made,
// never one another test file or worktree creates in the shared temp dir at the same moment.
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "py-run-")));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const env = (repo: FixtureRepo) => ({ ...baseEnv(repo), TMPDIR: TMP });

async function wf(repo: FixtureRepo, ...args: string[]) {
  const run = await runAsync(["main...feature", "--format", "json", ...args], repo.dir, env(repo));
  const report = run.stdout.trim().startsWith("{") ? (JSON.parse(run.stdout) as ReportV1) : null;
  return { ...run, report };
}

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const fixture = (head: Record<string, FileEntry>, base: Record<string, FileEntry> = CALM_BASE) =>
  pyFixture(repos, head, base);

/** P3-W1 for Python: 2 + floor(n/10) per wave, plus a tail canary when there are confirmations. */
function expectCanariesPassed(c: { count: number; passed: number } | undefined): void {
  expect(c?.count ?? 0).toBeGreaterThanOrEqual(2);
  expect(c?.passed).toBe(c?.count);
}

describe.skipIf(SKIP_PY)("wouldfail on a pytest project", () => {
  beforeEach(requirePython);
  it("runs mutants through pytest with probe selection, canaries and load proof", async () => {
    const repo = fixture({ "pkg/calc.py": CALC, "tests/test_calc.py": TESTS });
    // TC-SCP-027: a gitignored `.venv` is used with no venv active.
    const venv = dirname(dirname(PYTHON as string));
    const viaVenv = existsSync(join(venv, "pyvenv.cfg"));
    if (viaVenv) {
      symlinkSync(venv, join(repo.dir, ".venv"));
    }
    const run = await wf(
      repo,
      "--debug",
      "--max-mutants",
      "40",
      ...(viaVenv ? [] : ["--python", PYTHON as string]),
    );
    expect(run.code, run.stderr).toBeLessThan(3);
    const report = run.report as ReportV1;
    // OQ-06: name and version only, never a path.
    expect(report.run.python).toMatch(/^python[0-9.]*$/);
    expect(report.run.pythonVersion).toMatch(/^3\.\d+\.\d+$/);
    expect(report.run.packages).toEqual([
      expect.objectContaining({
        root: "",
        runner: "pytest",
        runnerVersion: expect.stringMatching(/^\d+\./),
      }),
    ]);
    if (viaVenv) {
      expect(run.stderr).toMatch(/\.venv\/bin\/python -m pytest/);
    }
    // TC-SEL-016 (pytest column) in the --debug spawn log.
    expect(run.stderr).toMatch(
      /-m pytest tests\/test_calc\.py -x -q -p no:cacheprovider -p m[0-9a-f]{16}/,
    );
    // TC-EXE-018: two canaries, both survived with proof; never in mutants[].
    expectCanariesPassed(report.run.canaries);
    expect(run.stderr).toMatch(/canary-statement/);
    expect(run.stderr).toMatch(/canary-text/);
    // TC-SEL-007: exact node IDs, Class::method and [param].
    const clampKill = on(report, 8).find((m) => m.status === "killed");
    expect(clampKill?.tests).toEqual(["tests/test_calc.py::TestClamp::test_clamp"]);
    const gradeMutant = on(report, 2).find((m) => m.status === "killed");
    expect(gradeMutant?.tests).toEqual(
      expect.arrayContaining([
        "tests/test_calc.py::test_grade[95]",
        "tests/test_calc.py::test_grade[99]",
      ]),
    );
    // TC-EXE-010: same-size swaps written within the second are executed, not stale (`>=`→`>`
    // on line 2 changes grade(90) only, which no test checks; `return "A"` → None is caught).
    expect(on(report, 3).map((m) => m.status)).toContain("killed");
    // TC-MUT-089: the Python clamp shape is marked, not run.
    expect(on(report, 8).find((m) => m.operator === "boundary")).toMatchObject({
      status: "equivalent",
      statusReason: "pattern:clamp",
    });
    // TC-CLS-022 (pytest): a test that skips itself under the mutant counts it survived.
    const labels = on(report, 14).filter((m) => m.status !== "equivalent");
    expect(labels.length).toBeGreaterThan(0);
    for (const m of labels) {
      expect(m.status, `${m.operator} ${m.replacement} ${m.statusReason}`).toBe("survived");
    }
    // TC-MUT-057 / TC-CLS-002: bytecode identity is equivalent, never executed.
    const zero = on(report, 18).filter((m) => m.statusReason === "bytecode-identical");
    for (const m of zero) {
      expect(m.status).toBe("equivalent");
    }
    // TC-MUT-058 (Python `#` form).
    expect(on(report, 22).every((m) => m.status === "ignored")).toBe(true);
    expect(on(report, 22)[0]?.statusReason).toBe("offset checked by the caller");
    // The Python front end's run root (helper copy and scratch) is gone after the run.
    expect(pythonRoots()).toEqual([]);
    // TC-SEL-023: nothing that names the tool reaches the tests.
    const dumps = readdirJson(repo.home);
    expect(dumps.length).toBeGreaterThan(0);
    for (const dump of dumps) {
      const named = [
        ...Object.keys(dump.env),
        ...["PYTHONPATH", "TMPDIR", "PYTHONPYCACHEPREFIX"].map((k) => dump.env[k] ?? ""),
        ...dump.argv,
        dump.cwd,
      ];
      expect(named.filter((s) => /wouldfail/i.test(s))).toEqual([]);
      expect(dump.env["PYTHONDONTWRITEBYTECODE"]).toBe("1");
    }
  }, 120_000);

  it("keeps CRLF and a BOM outside the span (N-W40-4)", async () => {
    const src = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        'def grade(points):\r\n    if points >= 90:\r\n        return "A"\r\n    return "B"\r\n',
      ),
    ]);
    const repo = fixture({
      "pkg/calc.py": src,
      "tests/test_calc.py":
        "from pkg.calc import grade\n\n\ndef test_grade():\n    assert grade(95) == 'A'\n    assert grade(5) == 'B'\n",
    });
    const run = await wf(repo, "--python", PYTHON as string);
    expect(run.code, run.stderr).toBeLessThan(3);
    const statuses = (run.report?.mutants ?? []).map((m) => m.status);
    expect(statuses).toContain("killed");
    expect(statuses).not.toContain("invalid");
  }, 120_000);

  it("mutates every supported extension (TC-SCP-012, dry run)", async () => {
    const js = "export function f(a) {\n  return a > 1;\n}\n";
    const ts = "export function f(a: number): boolean {\n  return a > 1;\n}\n";
    const head: Record<string, FileEntry> = {
      "pkg/calc.py": "def f(a):\n    return a > 1\n",
      "src/a.ts": ts,
      "src/b.tsx": ts,
      "src/c.mts": ts,
      "src/d.cts":
        "function f(a: number): boolean {\n  return a > 1;\n}\nmodule.exports = { f };\n",
      "src/e.js": js,
      "src/f.jsx": js,
      "src/g.mjs": js,
      "src/h.cjs": "function f(a) {\n  return a > 1;\n}\nmodule.exports = { f };\n",
    };
    const repo = fixture(head);
    const run = await runAsync(
      ["main...feature", "--dry-run", "--format", "json", "--python", PYTHON as string],
      repo.dir,
      env(repo),
    );
    expect(run.code, run.stderr).toBe(0);
    const files = new Set((JSON.parse(run.stdout) as ReportV1).mutants.map((m) => m.file));
    expect([...files].sort()).toEqual(Object.keys(head).sort());
  }, 60_000);

  it("dedupes `return 0` and keeps the control, and marks the clamp shape (TC-MUT-089, TC-MUT-090)", async () => {
    const fixtures = join(dirname(dirname(fileURLToPath(import.meta.url))), "fixtures", "py");
    const repo = fixture({
      "pkg/dedupe.py": readFileSync(join(fixtures, "dedupe.py")),
      "pkg/clamp.py": readFileSync(join(fixtures, "clamp_equiv.py")),
    });
    const run = await runAsync(
      ["main...feature", "--dry-run", "--format", "json", "--python", PYTHON as string],
      repo.dir,
      env(repo),
    );
    expect(run.code, run.stderr).toBe(0);
    const mutants = (JSON.parse(run.stdout) as ReportV1).mutants;
    // P4-E9: `return 0` gives `return 1` from both classes, so `constant` is the duplicate (as
    // in TS); the `y + 0` control keeps both.
    const zero = mutants.filter((m) => m.file === "pkg/dedupe.py" && m.line === 5);
    const ret = zero.find((m) => m.operator === "return");
    expect(ret?.replacement).toBe("1");
    expect(zero.find((m) => m.operator === "constant")).toMatchObject({
      status: "equivalent",
      statusReason: "duplicate",
      duplicateOf: ret?.id,
    });
    const plus = mutants.filter((m) => m.file === "pkg/dedupe.py" && m.line === 9);
    expect(plus.map((m) => m.statusReason)).not.toContain("duplicate");
    const clamp = mutants.filter(
      (m) => m.file === "pkg/clamp.py" && m.statusReason === "pattern:clamp",
    );
    expect(clamp.map((m) => m.line).sort((a, b) => a - b)).toEqual([5, 11]);
    for (const line of [16, 22, 28]) {
      const boundary = mutants.find(
        (m) => m.file === "pkg/clamp.py" && m.line === line && m.operator === "boundary",
      );
      expect(boundary?.statusReason ?? null, String(line)).toBeNull();
    }
  }, 60_000);

  it("names --selection all when tests import by a computed name (review m-F1)", async () => {
    const fee = "def fee(amount):\n    return amount + 1\n";
    const test =
      'import importlib\n\n\ndef test_fee():\n    calc = importlib.import_module("pkg." + "calc")\n    assert calc.fee(5) == 6\n';
    const repo = fixture({ "pkg/calc.py": fee, "tests/test_calc.py": test });
    const related = await wf(repo, "--python", PYTHON as string);
    expect(related.code, related.stderr).toBeLessThan(3);
    expect(on(related.report, 2).every((m) => m.status === "uncovered")).toBe(true);
    expect(related.stderr).toMatch(/computed name[^\n]*--selection all/);
    const all = await wf(repo, "--python", PYTHON as string, "--selection", "all");
    expect(all.code, all.stderr).toBeLessThan(3);
    expect(on(all.report, 2).some((m) => m.status === "killed")).toBe(true);
    expect(all.stderr).not.toMatch(/computed name/);
  }, 180_000);

  it("dry-runs with an interpreter that has no pytest (P4-E5 as amended)", async () => {
    const repo = fixture({ "pkg/calc.py": CALC });
    const stub = join(repo.home, "python-no-pytest");
    writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(PYTHON)} -I -S "$@"\n`, { mode: 0o755 });
    const dry = await runAsync(
      ["main...feature", "--dry-run", "--format", "json", "--python", stub],
      repo.dir,
      env(repo),
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect((JSON.parse(dry.stdout) as ReportV1).mutants.length).toBeGreaterThan(0);
    // A real run still needs pytest (TC-SCP-032).
    expect((await wf(repo, "--python", stub)).code).toBe(3);
  }, 60_000);

  it("escalates a fully caught line once, within maxMutants (PR-3A-12 for Python)", async () => {
    const big = "def big(n):\n    return n > 2\n\n\ndef loose(n):\n    return n > 5\n";
    const tests =
      "from pkg.calc import big, loose\n\n\ndef test_big():\n    assert big(3) is True\n    assert big(2) is False\n    assert big(1) is False\n\n\ndef test_loose():\n    loose(9)\n";
    const run = async (config: Record<string, number>) => {
      const repo = fixture(
        { "pkg/calc.py": big, "tests/test_calc.py": tests },
        { ...BASE, "wouldfail.config.json": JSON.stringify({ ...CALM, ...config }) },
      );
      return wf(repo, "--python", PYTHON as string);
    };
    const one = await run({ maxMutantsPerLine: 1 });
    expect(one.code, one.stderr).toBeLessThan(3);
    const line2 = on(one.report, 2);
    const escalated = line2.filter((m) => m.escalated === true);
    expect(escalated).toHaveLength(1);
    expect(["killed", "survived", "timeout"]).toContain(escalated[0]?.status);
    // The line whose mutant survived is not escalated; dispatched mutants never are.
    expect(on(one.report, 6).some((m) => m.escalated === true)).toBe(false);
    const capped = await run({ maxMutantsPerLine: 1, maxMutants: 1 });
    expect((capped.report?.mutants ?? []).some((m) => m.escalated === true)).toBe(false);
  }, 180_000);

  it("lists guard deletions in a dry run and drops them with operators.delete off (TC-MUT-093)", async () => {
    const src =
      "def check(k, d):\n    if k not in d:\n        raise KeyError(k)\n    try:\n        return d[k]\n    except ValueError:\n        raise\n";
    const repo = fixture({ "pkg/calc.py": src });
    const on = await runAsync(
      ["main...feature", "--dry-run", "--format", "json", "--python", PYTHON as string],
      repo.dir,
      env(repo),
    );
    const deletes = (JSON.parse(on.stdout) as ReportV1).mutants.filter(
      (m) => m.operator === "delete",
    );
    expect(deletes.map((m) => m.line).sort()).toEqual([3, 7]);
    writeFileSync(
      join(repo.dir, "wouldfail.config.json"),
      JSON.stringify({ operators: { delete: false } }),
    );
    const off = await runAsync(
      [
        "main...feature",
        "--dry-run",
        "--format",
        "json",
        "--python",
        PYTHON as string,
        "--config",
        "wouldfail.config.json",
      ],
      repo.dir,
      env(repo),
    );
    expect(off.stdout).not.toContain('"delete"');
  }, 60_000);
});

function readdirJson(
  dir: string,
): Array<{ env: Record<string, string>; argv: string[]; cwd: string }> {
  return readdirSync(dir)
    .filter((n) => /^env-\d+\.json$/.test(n))
    .map((n) => JSON.parse(readFileSync(join(dir, n), "utf8")));
}

/** Leftover Python front-end roots in this file's temp dir: `tmp-*` holding the helper copy. */
function pythonRoots(): string[] {
  return readdirSync(TMP)
    .filter((n) => n.startsWith("tmp-"))
    .filter((n) => {
      try {
        const entries = readdirSync(join(TMP, n));
        return entries.includes("work") && entries.some((e) => /^[0-9a-f]{12}\.py$/.test(e));
      } catch {
        return false;
      }
    });
}

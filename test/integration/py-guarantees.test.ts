/**
 * JS guarantees that were assumed for Python, now checked through the real engine (QA ledger):
 * run-kind markers (TC-EXE-040/042), a source-reactive test (N-B6-2), a flaky test and the double
 * baseline (N-B6-1, TC-EXE-014/017), false kills with 3 workers (N-W08-1/2, N-PM-14), forced exits
 * (N-PM-1/2) and huge output (N-PM-19). None may give a wrong PASS or an inflated score. Needs an
 * interpreter with pytest; skips otherwise.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { ReportV1 } from "../../src/core/report-types.ts";
import type { FileEntry, FixtureRepo } from "../harness/fixture-repo.ts";
import {
  BASE,
  CALM_BASE,
  PYTHON,
  pyFixture,
  requirePython,
  SKIP_PY,
  wf,
} from "../harness/py-project.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const fixture = (head: Record<string, FileEntry>, base: Record<string, FileEntry> = CALM_BASE) =>
  pyFixture(repos, head, base);

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wf-pyg-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FEE = "def fee(a):\n    if a > 100:\n        return a * 2\n    return a + 1\n";
/** A strong test of FEE: every mutant is killed when the test is honest. */
const STRONG =
  "    assert calc.fee(500) == 1000\n    assert calc.fee(100) == 101\n    assert calc.fee(5) == 6\n";
/** A weak test of FEE: most mutants survive when the test is honest. */
const WEAK = "    calc.fee(500)\n    calc.fee(5)\n";

const statusesOf = (report: ReportV1 | null) =>
  Object.fromEntries((report?.mutants ?? []).map((m) => [m.id, m.status]));

describe.skipIf(SKIP_PY)("Python guarantees through the real engine", () => {
  beforeEach(requirePython);
  it("TC-EXE-040/042: canary and mutant runs look alike (env keys, argv shape, plugin marker)", async () => {
    const dir = scratch();
    const log = join(dir, "runs.jsonl");
    const test = `import hashlib, json, os, re, sys
from pkg import calc


def test_fee():
    with open(calc.__file__, "rb") as f:
        # P4-D16 pads the file afresh before every run: key the code, not the padding.
        key = hashlib.sha256(re.sub(rb"(?:#-*\\r?\\n)+\\Z", b"", f.read()).rstrip()).hexdigest()
    shape = [re.sub(r"^m[0-9a-f]{16}$", "PLUGIN", a) for a in sys.argv[1:]]
    with open(${JSON.stringify(log)}, "a") as f:
        f.write(json.dumps({"key": key, "trace": sys.gettrace() is not None, "argv": shape, "env": sorted(os.environ)}) + "\\n")
${STRONG}`;
    const repo = fixture({ "pkg/calc.py": FEE, "tests/test_calc.py": test });
    const run = await wf(repo, "--python", PYTHON as string, "--debug");
    expect(run.code, run.stderr).toBeLessThan(3);
    const rows = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { key: string; trace: boolean; argv: string[]; env: string[] });
    const pristine = rows.find((r) => r.trace)?.key;
    const marked = rows.filter((r) => r.key !== pristine);
    // Canaries ran (two at least) and are among the marked runs.
    expect(
      run.stderr.match(/phase="canary-(?:statement|text)"/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(2);
    expect(marked.length).toBeGreaterThan(2);
    // The very last pytest run of the job is the final canary (after every mutant).
    const lines = run.stderr.split("\n");
    const lastCanary = lines.findLastIndex((l) => /phase="canary-(?:statement|text)"/.test(l));
    expect(lines.slice(lastCanary + 1).filter((l) => /phase="pytest-spawn"/.test(l))).toEqual([]);
    expect(lastCanary).toBeGreaterThan(
      lines.findLastIndex((l) => /phase="pytest-spawn"/.test(l)) - 1,
    );
    // One shape for every marked run: a conftest cannot fail only the real mutants.
    const shapes = new Set(marked.map((r) => JSON.stringify([r.argv, r.env])));
    expect([...shapes], JSON.stringify(marked.slice(0, 3))).toHaveLength(1);
  }, 180_000);

  it("N-B6-2: a test that fails whenever the source file changes never passes", async () => {
    const dir = scratch();
    const test = `import hashlib, os, re
from pkg import calc

RECORD = ${JSON.stringify(join(dir, "hash"))}


def test_fee():
    with open(calc.__file__, "rb") as f:
        # P4-D16 pads the file afresh before every run: key the code, not the padding.
        key = hashlib.sha256(re.sub(rb"(?:#-*\\r?\\n)+\\Z", b"", f.read()).rstrip()).hexdigest()
    if not os.path.exists(RECORD):
        open(RECORD, "w").write(key)
    assert open(RECORD).read() == key, "the source changed"
${WEAK}`;
    const repo = fixture({ "pkg/calc.py": FEE, "tests/test_calc.py": test });
    const run = await wf(repo, "--python", PYTHON as string);
    expect(run.report?.summary.verdict, run.stderr).not.toBe("pass");
    expect(run.code).toBe(3);
    expect(run.report?.summary.error?.code).toBe("WF-E312");
  }, 180_000);

  it("P4-D16: an honest test that hashes its source file sees the padding, and the baseline says so", async () => {
    // A real project's test can pin a source file's bytes (a hash or a snapshot of the file).
    // The padding changes them in every run, baselines included: the baseline fails, NOT
    // MEASURED with the failing test named, never a score (docs/troubleshooting.md).
    const pinned = createHash("sha256").update(FEE).digest("hex");
    const test = `import hashlib
from pkg import calc


def test_fee():
    with open(calc.__file__, "rb") as f:
        assert hashlib.sha256(f.read()).hexdigest() == ${JSON.stringify(pinned)}, "calc.py changed"
${WEAK}`;
    const repo = fixture({ "pkg/calc.py": FEE, "tests/test_calc.py": test });
    const run = await wf(repo, "--python", PYTHON as string);
    expect(run.report?.summary.verdict, run.stderr).toBe("error");
    expect(run.code).toBe(3);
    expect(["WF-E306", "WF-E314"]).toContain(run.report?.summary.error?.code);
    expect(run.report?.summary.error?.failingTests.join(" ") ?? "").toContain("test_fee");
  }, 180_000);

  it("N-B6-1 / TC-EXE-014/017: a flaky test never passes, and the baseline runs twice", async () => {
    const dir = scratch();
    const log = join(dir, "baseline");
    const test = `import os, random, sys
from pkg import calc


def test_fee():
    if "-x" not in sys.argv:
        with open(${JSON.stringify(log)}, "a") as f:
            f.write("b\\n")
    assert random.random() < 0.5, "flaky"
${STRONG}`;
    const repo = fixture({ "pkg/calc.py": FEE, "tests/test_calc.py": test });
    const run = await wf(repo, "--python", PYTHON as string);
    expect(run.report?.summary.verdict, run.stderr).not.toBe("pass");
    expect(run.code).toBe(3);
    // A steady project's baseline: exactly two full runs (no -x) before any mutant.
    const steady = fixture({
      "pkg/calc.py": FEE,
      "tests/test_calc.py": `import sys
from pkg import calc


def test_fee():
    if "-x" not in sys.argv:
        with open(${JSON.stringify(join(dir, "steady"))}, "a") as f:
            f.write("b\\n")
${STRONG}`,
    });
    const ok = await wf(steady, "--python", PYTHON as string);
    expect(ok.code, ok.stderr).toBeLessThan(3);
    expect(readFileSync(join(dir, "steady"), "utf8").trim().split("\n")).toHaveLength(2);
  }, 240_000);

  // M-08 for Python: "Address already in use" and "database is locked" are contention, so each
  // such kill gets one serial 2T re-run that decides it (ruling on QA 4a/4b, 2026-12-22). A
  // short minimum T keeps the reserve from crowding out mutants under the CLI's 300 s budget.
  it.each([
    [
      "a fixed port",
      `import socket, time


def _hold():
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 0)
    s.bind(("127.0.0.1", 47613))
    s.listen(1)
    time.sleep(0.3)
    s.close()
`,
    ],
    [
      "a shared sqlite file",
      `import sqlite3, time


def _hold():
    db = sqlite3.connect(DB, timeout=0)
    db.execute("create table if not exists t (n integer)")
    db.execute("begin exclusive")
    db.execute("insert into t values (1)")
    time.sleep(0.3)
    db.commit()
    db.close()
`,
    ],
    [
      "a mutant that writes fixtures",
      `import os


def _hold():
    path = os.path.join(os.path.dirname(__file__), "data.txt")
    with open(path, "w") as f:
        f.write("written by a test")
`,
    ],
  ])(
    "N-W08 / N-PM-14: %s gives the same statuses at 3 workers as at 1",
    async (_name, hold) => {
      const dir = scratch();
      const test = `DB = ${JSON.stringify(join(dir, "shared.sqlite"))}
${hold}
from pkg import calc


def test_fee():
    _hold()
${STRONG}

def test_weak():
    _hold()
${WEAK}`;
      const settings = { minTimeout: 10, budget: 900 };
      const make = () =>
        fixture(
          { "pkg/calc.py": FEE, "tests/test_calc.py": test },
          { ...BASE, "wouldfail.config.json": JSON.stringify(settings) },
        );
      const one = await wf(make(), "--python", PYTHON as string, "--concurrency", "1");
      const three = await wf(make(), "--python", PYTHON as string, "--concurrency", "3");
      expect(one.code, one.stderr).toBeLessThan(3);
      // No false kill and no dropped survivor (N-W08, P4-D10): a kill that lost a port or a lock
      // is re-run serially at 2T, and that run decides, so the statuses match the 1-worker run.
      const solo = statusesOf(one.report);
      const busy = Object.fromEntries(
        (three.report?.mutants ?? []).map((m) => [
          m.id,
          m.statusReason === "survived-after-contention" ? "survived" : m.status,
        ]),
      );
      expect(busy, three.stderr).toEqual(solo);
      expect(three.report?.summary.caught).toBe(one.report?.summary.caught);
    },
    300_000,
  );

  it.each([
    [
      "os._exit(0) from a conftest",
      "import os\n\n\ndef pytest_sessionfinish(session, exitstatus):\n    os._exit(0)\n",
    ],
    [
      "exit 0 before any result is written",
      "import os\n\n\ndef pytest_runtest_setup(item):\n    os._exit(0)\n",
    ],
  ])(
    "N-PM-1/2: %s never passes",
    async (_name, conftest) => {
      const repo = fixture({
        "pkg/calc.py": FEE,
        "tests/test_calc.py": `from pkg import calc


def test_fee():
${WEAK}`,
        "tests/conftest.py": conftest,
      });
      const run = await wf(repo, "--python", PYTHON as string);
      expect(run.report?.summary.verdict, run.stderr).not.toBe("pass");
      expect(run.code, run.stderr).toBe(3);
      // No mutant is a kill on the strength of an exit alone.
      expect((run.report?.mutants ?? []).filter((m) => m.status === "killed")).toEqual([]);
    },
    180_000,
  );

  it("N-PM-19: huge output is never a kill", async () => {
    const repo = fixture({
      "pkg/calc.py": FEE,
      "tests/test_calc.py": `import sys
from pkg import calc


def test_fee():
    sys.stdout.write("x" * (20 * 1024 * 1024))
    sys.stderr.write("y" * (20 * 1024 * 1024))
${WEAK}`,
    });
    const run = await wf(repo, "--python", PYTHON as string);
    expect(run.code, run.stderr).toBeLessThan(3);
    const killed = (run.report?.mutants ?? []).filter((m) => m.status === "killed");
    // The weak test asserts nothing, so nothing may be killed (no crash or truncation kill).
    expect(killed, JSON.stringify(killed.map((m) => [m.id, m.statusReason]))).toEqual([]);
    expect(run.report?.summary.verdict).toBe("fail");
  }, 240_000);
});

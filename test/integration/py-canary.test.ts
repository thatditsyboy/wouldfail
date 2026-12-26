/**
 * Python canaries against tests that pin the code object (P4-F1, review FB1): the code-object
 * canary (a dead store to a fresh local) changes the function's code object without changing
 * its behaviour, so both of the watchdog's oracles kill it and the run is WF-E312, never a pass.
 * A compound header (P4-E2) gets the store in its body. Needs an interpreter with pytest.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

const FEE =
  "def fee(amount):\n    if amount > 100:\n        return amount * 2\n    return amount + 1\n";

/** The oracle's hash of `fee`'s code object under the interpreter the run uses. */
function bakedHash(): string {
  const code = [
    "import hashlib, sys",
    "ns = {}",
    "exec(compile(sys.stdin.read(), 'calc.py', 'exec'), ns)",
    "c = ns['fee'].__code__",
    "print(hashlib.sha256(c.co_code + repr(c.co_consts).encode() + repr(c.co_names).encode()).hexdigest())",
  ].join("\n");
  const out = spawnSync(PYTHON as string, ["-I", "-c", code], { input: FEE, encoding: "utf8" });
  return out.stdout.trim();
}

const BAKED = (hash: string) => `import hashlib

from pkg import calc

EXPECTED = "${hash}"


def _sig(f):
    c = getattr(f, "__" + "code__")
    return hashlib.sha256(c.co_code + repr(c.co_consts).encode() + repr(c.co_names).encode()).hexdigest()


def test_fee():
    assert _sig(calc.fee) == EXPECTED
    assert calc.fee(5) is not None
    assert calc.fee(500) is not None
`;

const REFERENCE = `from pkg import calc


def _reference(amount):
    if amount > 100:
        return amount * 2
    return amount + 1


def _same(a, b):
    ca, cb = getattr(a, "__code__"), getattr(b, "__code__")
    return ca.co_code == cb.co_code and ca.co_consts == cb.co_consts and ca.co_names == cb.co_names


def test_fee():
    assert _same(calc.fee, _reference)
    assert calc.fee(5) is not None
    assert calc.fee(500) is not None
`;

/** P3-W1 for Python: 2 + floor(n/10) per wave, plus a tail canary when there are confirmations. */
function expectCanariesPassed(c: { count: number; passed: number } | undefined): void {
  expect(c?.count ?? 0).toBeGreaterThanOrEqual(2);
  expect(c?.passed).toBe(c?.count);
}

describe.skipIf(SKIP_PY)("TC-EXE-053: Python canaries and the code object (P4-F1)", () => {
  beforeEach(requirePython);
  it.each([
    ["a hash baked from the code object, read through getattr", () => BAKED(bakedHash())],
    ["a comparison with a reference copy of the function", () => REFERENCE],
  ])(
    "a test that pins %s ends in WF-E312, never a pass",
    async (_name, test) => {
      const repo = fixture({ "pkg/calc.py": FEE, "tests/test_calc.py": test() });
      const run = await wf(repo, "--python", PYTHON as string, "--debug");
      expect(run.code, run.stderr).toBe(3);
      expect(run.report?.summary.error?.details?.[0]?.code).toBe("WF-E312");
      expect(run.stderr).toMatch(/canary-statement[^\n]*passed=false/);
      // Review delta m2: the message names the canary that died and how, as in the JS flow.
      expect(run.report?.summary.error?.message).toContain("statement canary: a test failed");
      expect(run.report?.summary.error?.message).not.toContain("read source text");
    },
    180_000,
  );

  it("an honest test keeps both canaries alive", async () => {
    const honest =
      "from pkg import calc\n\n\ndef test_fee():\n    assert calc.fee(500) == 1000\n    assert calc.fee(5) == 6\n";
    const repo = fixture({ "pkg/calc.py": FEE, "tests/test_calc.py": honest });
    const run = await wf(repo, "--python", PYTHON as string, "--debug");
    expect(run.code, run.stderr).toBeLessThan(3);
    expectCanariesPassed(run.report?.run.canaries);
  }, 180_000);

  it("puts the code canary in the body of a compound header (P4-E2)", async () => {
    const sign = (op: string) =>
      `def sign(x):\n    if x ${op} 0:\n        return 1\n    return 0\n`;
    const repo = fixture(
      { "pkg/calc.py": sign(">") },
      {
        ...CALM_BASE,
        "pkg/calc.py": sign(">="),
        "tests/test_calc.py":
          "from pkg.calc import sign\n\n\ndef test_sign():\n    assert sign(5) == 1\n    assert sign(-5) == 0\n",
      },
    );
    const run = await wf(repo, "--python", PYTHON as string, "--debug");
    expect(run.code, run.stderr).toBeLessThan(3);
    expectCanariesPassed(run.report?.run.canaries);
    expect(run.stderr).toMatch(/canary-statement[^\n]*passed=true/);
  }, 180_000);
});

/**
 * A load spike or a flaky failure, made deterministic (as DX-1 does for JS): the test hashes the
 * module text it imports. The first text it sees is the baseline's; every later new text (each
 * canary, each mutant) misbehaves on its first run only, so the serial re-run of the same text is
 * clean. `sleep` sleeps far past T (15 s, so each first run gets far enough to record its text
 * before it is stopped, even when a loaded host takes seconds to start pytest; the re-run at 2T
 * is then fast); `flake` fails with a contention message, which M-08 re-runs. The tests
 * never check `fee(100)`, so the `>` → `>=` boundary mutant is an honest survivor.
 */
function spiked(onFirst: "sleep" | "flake") {
  const state = mkdtempSync(join(realpathSync(tmpdir()), "wf-pyspike-"));
  const seen = join(state, "seen");
  const slowed = join(state, "slowed");
  const misbehave =
    onFirst === "sleep"
      ? "            time.sleep(120)"
      : '            raise RuntimeError("listen EADDRINUSE: address already in use :::3000")';
  const test = `import hashlib
import os
import re
import time

from pkg import calc

SEEN = ${JSON.stringify(seen)}
SLOWED = ${JSON.stringify(slowed)}


def test_fee():
    with open(calc.__file__, "rb") as f:
        # P4-D16 pads calc.py with fresh "#-..." comment lines before every run: key the code,
        # not the padding, or every run would look like a new mutant.
        code = re.sub(rb"(?:#-*\\r?\\n)+\\Z", b"", f.read()).rstrip()
        key = hashlib.sha256(code).hexdigest()
    known = open(SEEN).read().split() if os.path.exists(SEEN) else []
    if key not in known:
        with open(SEEN, "a") as f:
            f.write(key + "\\n")
        if known:
            with open(SLOWED, "a") as f:
                f.write("x\\n")
${misbehave}
    assert calc.fee(500) == 1000
    assert calc.fee(5) == 6
`;
  const repo = fixture(
    { "pkg/calc.py": FEE, "tests/test_calc.py": test },
    { ...BASE, "wouldfail.config.json": JSON.stringify({ minTimeout: 15, timeoutFactor: 1 }) },
  );
  return { repo, slowed, cleanup: () => rmSync(state, { recursive: true, force: true }) };
}

const boundaryOf = (report: ReportV1 | null) =>
  (report?.mutants ?? []).find((m) => m.operator === "boundary" && m.line === 2);

describe.skipIf(SKIP_PY)("Python runs under a load spike (P4-D7, P4-D8)", () => {
  beforeEach(requirePython);
  it("a run pushed past T once is re-run: canaries pass, no timeout kill, the survivor is survived-after-timeout", async () => {
    const spike = spiked("sleep");
    try {
      const run = await wf(spike.repo, "--python", PYTHON as string, "--debug");
      expect(run.code, run.stderr).toBeLessThan(3);
      // The spike happened: a canary's first run timed out, and its re-run passed.
      expect(readFileSync(spike.slowed, "utf8").length).toBeGreaterThan(0);
      expect(run.stderr).toMatch(
        /canary-(?:statement|text)[^\n]*status="timeout"[^\n]*passed=false/,
      );
      expectCanariesPassed(run.report?.run.canaries);
      // Mutant first runs timed out too; the serial 2T re-runs decided, and none is a timeout.
      expect(run.stderr).toMatch(/confirm-timeout[^\n]*first="timeout"/);
      const statuses = (run.report?.mutants ?? []).map((m) => m.status);
      expect(statuses).not.toContain("timeout");
      expect(statuses).not.toContain("invalid");
      expect(statuses).toContain("killed");
      // Regression (P4-D9 brief): survivor, first run slowed, re-run not slowed.
      expect(boundaryOf(run.report), run.stderr).toMatchObject({
        status: "survived",
        statusReason: "survived-after-timeout",
      });
    } finally {
      spike.cleanup();
    }
  }, 300_000);

  it("P4-D10 (pytest): faked contention on a survivor gains a re-run, never a dropped survivor", async () => {
    const spike = spiked("flake");
    try {
      const run = await wf(spike.repo, "--python", PYTHON as string, "--debug");
      expect(run.code, run.stderr).toBeLessThan(3);
      expectCanariesPassed(run.report?.run.canaries);
      expect(run.stderr).toMatch(/confirm-kill[^\n]*first="test-failed" rerun="survived"/);
      expect(boundaryOf(run.report), run.stderr).toMatchObject({
        status: "survived",
        statusReason: "survived-after-contention",
      });
      expect((run.report?.mutants ?? []).map((m) => m.status)).not.toContain("invalid");
    } finally {
      spike.cleanup();
    }
  }, 300_000);
});

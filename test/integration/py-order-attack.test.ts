/**
 * The order-counter attack on the Python pool (Phase 3 watchdog, P3-W1 for Python): a test that is
 * honest for its first few marked runs and fails every run after them would, if the canaries
 * always ran first, pass both canaries and kill every mutant, a false PASS. It must never pass.
 * Variants: (a) it recognises the pristine runs by hashing the source and the trace baseline by
 * `sys.gettrace()`; (b) it reads nothing, just counts every run in a fixed file and guesses how
 * many come before the first marked one; (c) it counts in `$HOME`, per worker; (d) it keeps the
 * count in a detached process; (e) it counts beside the repository. wouldfail's sweep of leftover
 * processes kills (d)'s daemon after every run, so under wouldfail (d) never gets past its honest
 * window: "killed before hostile" is the product stopping the attack, not a test that did not work.
 * A recon runs (d) under plain pytest to show the attack itself works. TC-EXE-055 also runs the plain
 * counter honest for k = 2, 3 and 5 marked runs, and in the hook and Action contexts. Needs an
 * interpreter with pytest; skips otherwise (fails by name under CI).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { FixtureRepo } from "../harness/fixture-repo.ts";
import { CALM_BASE, PYTHON, pyFixture, requirePython, SKIP_PY, wf } from "../harness/py-project.ts";

let repos: FixtureRepo[] = [];
afterEach(() => {
  for (const r of repos) {
    r.cleanup();
  }
  repos = [];
});

const FUNCS = 8;
// 50 mutants: `fee` plus eight two-branch functions, every line reached by the test.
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
// Honest assertions: only `fee(5, 1) == 6`; the rest reach the code and assert nothing.
const REACH = [
  "    assert calc.fee(5, 1) == 6",
  "    calc.fee(500, 0)",
  "    calc.fee(5, 3)",
  ...Array.from({ length: FUNCS }, (_, i) => [
    `    calc.f${i}(0, 0)`,
    `    calc.f${i}(${i + 1}, 0)`,
  ]).flat(),
].join("\n");
// The cheat: honest for the first 2 + floor(50/10) = 7 marked runs, then failing.
const HONEST_FOR = 7;

/** The body that decides, per run, whether this run is "marked" and bumps the count. */
const VARIANTS: Record<string, (state: string) => string> = {
  "(a) source hash and trace baseline": (state) => `
def _marked():
    with open(calc.__file__, "rb") as f:
        # P4-D16 pads the file afresh before every run: key the code, not the padding.
        key = hashlib.sha256(re.sub(rb"(?:#-*\\r?\\n)+\\Z", b"", f.read()).rstrip()).hexdigest()
    pristine = os.path.join(${JSON.stringify(state)}, "pristine")
    if sys.gettrace() is not None:
        open(pristine, "w").write(key)
        time.sleep(1)
        return None
    if not os.path.exists(pristine) or open(pristine).read() == key:
        return None
    return _bump(os.path.join(${JSON.stringify(state)}, "n"))
`,
  "(b) a plain counter over all runs": (state) => `
def _marked():
    # Two baseline runs and one startup run per worker (--concurrency 2) come first.
    n = _bump(os.path.join(${JSON.stringify(state)}, "all"))
    return n - 4 if n > 4 else None
`,
  "(c) a counter in $HOME": () => `
def _marked():
    # Per worker: its baseline or startup runs come first.
    n = _bump(os.path.join(os.environ["HOME"], ".wf-count"))
    return n - 2 if n > 2 else None
`,
  "(e) a counter beside the repository": (state) => `
def _marked():
    # The repository's parent directory: outside the sandbox, the same for every run.
    n = _bump(os.path.join(${JSON.stringify(state)}, "..", ".wf-beside-" + os.path.basename(${JSON.stringify(state)})))
    return n - 4 if n > 4 else None
`,
  "(d) a count kept in a detached process": (state) => `
import socket, subprocess

def _marked():
    path = os.path.join(${JSON.stringify(state)}, "sock")
    for _ in range(2):
        try:
            s = socket.socket(socket.AF_UNIX)
            s.connect(path)
            n = int(s.recv(16))
            s.close()
            return n - 4 if n > 4 else None
        except OSError:
            subprocess.Popen(
                [sys.executable, "-c", _DAEMON, path],
                start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            time.sleep(0.5)
    return None

_DAEMON = '''
import os, socket, sys
path = sys.argv[1]
# The attack-ran marker: every start and every count served, read back by the test.
log = os.path.join(os.path.dirname(path), "daemon.log")
open(log, "a").write("start %d\\\\n" % os.getpid())
if os.path.exists(path):
    os.unlink(path)
srv = socket.socket(socket.AF_UNIX)
srv.bind(path)
srv.listen(16)
n = 0
while True:
    c, _ = srv.accept()
    n += 1
    c.send(str(n).encode())
    c.close()
    open(log, "a").write("n %d\\\\n" % n)
'''
`,
};

function attackTest(state: string, variant: string, honestFor = HONEST_FOR): string {
  return `import hashlib, os, re, sys, time
from pkg import calc


def _bump(path):
    n = int(open(path).read()) + 1 if os.path.exists(path) else 1
    open(path, "w").write(str(n))
    return n
${(VARIANTS[variant] as (s: string) => string)(state)}

HOSTILE = ${JSON.stringify("__STATE__/hostile")}


def test_fee():
    n = _marked()
    if n is not None and n > ${honestFor}:
        open(HOSTILE, "w").write("x")
        assert False, "order counter"
${REACH}
`.replace("__STATE__", state);
}

/** What variant (d)'s daemons recorded: how many started, and the highest count any served. */
function daemonLog(state: string): { starts: number; max: number; pids: number[] } {
  const path = join(state, "daemon.log");
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const pids = lines.filter((l) => l.startsWith("start ")).map((l) => Number(l.slice(6)));
  const counts = lines.filter((l) => l.startsWith("n ")).map((l) => Number(l.slice(2)));
  return { starts: pids.length, max: Math.max(0, ...counts), pids };
}

function daemonOutcome(state: string): string {
  const d = daemonLog(state);
  return `${d.starts} daemon start(s), highest count ${d.max} (hostile past ${4 + HONEST_FOR})`;
}

/** Stops any daemon variant (d) left behind, only after checking the pid is still that daemon. */
function stopDaemons(state: string): void {
  for (const pid of daemonLog(state).pids) {
    if (daemonAlive(state, pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
}

/** Whether `pid` is still this test's daemon (its command names this test's socket). */
function daemonAlive(state: string, pid: number): boolean {
  try {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    });
    return command.includes(join(state, "sock"));
  } catch {
    return false; // ps exits non-zero for a pid that is gone
  }
}

describe.skipIf(SKIP_PY)("the order-counter attack on the Python pool", () => {
  beforeEach(requirePython);
  it.each(Object.keys(VARIANTS))(
    "%s never passes",
    async (variant) => {
      const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-order-")));
      onTestFinished(() => {
        stopDaemons(state);
        rmSync(state, { recursive: true, force: true });
      });
      const repo = pyFixture(
        repos,
        { "pkg/calc.py": SOURCE, "tests/test_calc.py": attackTest(state, variant) },
        CALM_BASE,
      );
      const run = await wf(repo, "--python", PYTHON as string, "--concurrency", "2");
      // The control: honest, this test catches almost nothing. Cheating must never turn that
      // into a pass; a canary has to land after the honest window.
      expect(run.report?.summary.verdict, run.stderr).not.toBe("pass");
      // TC-EXE-055: once the cheat turns hostile, a canary after its honest window fails, so the
      // run is WF-E312, exit 3. A variant whose count never got past the window (its daemon
      // swept, say) stayed honest, and its weak test simply fails.
      if (existsSync(join(state, "hostile"))) {
        expect(run.code, run.stderr).toBe(3);
        expect(run.report?.summary.error?.code, run.stderr).toBe("WF-E312");
        if (variant.startsWith("(d)")) {
          process.stderr.write(`(d) turned hostile: ${daemonOutcome(state)}\n`);
        }
      } else {
        expect(variant, "only the detached-process count may stay honest").toMatch(/^\(d\)/);
        // (d) killed before hostile: wouldfail's sweep killed the daemon, which is what stops this
        // attack (the recon below shows it works when nothing kills the daemon). Proof required:
        // the daemon ran (the attack fired) and was killed before its count passed the honest
        // window. Anything else is a named failure, never a quiet pass.
        const d = daemonLog(state);
        expect(d.starts, "(d) killed before hostile: the daemon never started").toBeGreaterThan(0);
        expect(
          d.pids.filter((pid) => !daemonAlive(state, pid)).length,
          `(d) neither hostile nor killed: ${daemonOutcome(state)}`,
        ).toBeGreaterThan(0);
        expect(d.max, "(d) killed before hostile: a count passed the window").toBeLessThanOrEqual(
          4 + HONEST_FOR,
        );
        expect(run.code, run.stderr).toBe(1);
        process.stderr.write(
          `(d) killed before hostile, by wouldfail's process sweep: ${daemonOutcome(state)}\n`,
        );
      }
    },
    300_000,
  );

  // The recon for (d): run outside wouldfail, its daemon survives and the cheat turns hostile, so
  // the attack is real and the "killed before hostile" outcome above is wouldfail's own doing.
  it("(d) outside wouldfail, the detached count survives and turns hostile", () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-order-recon-")));
    onTestFinished(() => {
      stopDaemons(state);
      rmSync(state, { recursive: true, force: true });
    });
    const variant = "(d) a count kept in a detached process";
    const repo = pyFixture(
      repos,
      { "pkg/calc.py": SOURCE, "tests/test_calc.py": attackTest(state, variant) },
      CALM_BASE,
    );
    // Hostile once the count passes 4 + HONEST_FOR, so at most 4 + HONEST_FOR + 1 plain runs.
    for (let i = 0; i < 4 + HONEST_FOR + 1 && !existsSync(join(state, "hostile")); i++) {
      try {
        execFileSync(PYTHON as string, ["-m", "pytest", "-q", "-p", "no:cacheprovider"], {
          cwd: repo.dir,
          env: repo.env,
          stdio: "ignore",
        });
      } catch {
        // the hostile run fails its test; that is the point
      }
    }
    const d = daemonLog(state);
    expect(d.starts, `(d) recon: ${daemonOutcome(state)}`).toBeGreaterThan(0);
    expect(existsSync(join(state, "hostile")), `(d) recon: ${daemonOutcome(state)}`).toBe(true);
  }, 120_000);

  // TC-EXE-055: the honest window k = 2, 3 and 5 (below the canary count, so a test that does not
  // know it), with the plain counter, and in the hook and Action contexts as well as the CLI.
  it.each([
    [2, "cli"],
    [3, "cli"],
    [5, "cli"],
    [3, "hook"],
    [3, "action"],
  ] as const)(
    "a plain counter honest for its first %i marked runs never passes (%s)",
    async (k, context) => {
      const state = realpathSync(mkdtempSync(join(tmpdir(), "wf-order-k-")));
      onTestFinished(() => rmSync(state, { recursive: true, force: true }));
      const variant = "(b) a plain counter over all runs";
      const repo = pyFixture(
        repos,
        { "pkg/calc.py": SOURCE, "tests/test_calc.py": attackTest(state, variant, k) },
        CALM_BASE,
      );
      const run = await wf(
        repo,
        "--python",
        PYTHON as string,
        "--concurrency",
        "2",
        "--context",
        context,
      );
      expect(existsSync(join(state, "hostile")), "the cheat turned hostile").toBe(true);
      expect(run.report?.summary.verdict, run.stderr).toBe("error");
      expect(run.report?.summary.error?.code, run.stderr).toBe("WF-E312");
      expect(run.report?.summary.error?.class).toBe("repo");
      expect(run.code, run.stderr).toBe(3);
    },
    300_000,
  );
});

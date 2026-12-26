// Watchdog finding 1 on tamper-gap: the Python helper parses the change's own test files, so a file
// can make it crash or stall. That must never be an environment-class WF-E326, which a gate does
// not fail on. The one call is retried file by file under a time cap: the file that crashes it and
// the file that stalls it are each WF-E327, class repo, and the other files are read normally
// (the isolation itself is in facts-retry.test.ts). CLI and hook get a python3 on PATH that breaks on those
// two files; the Action gets the same through its process port, since it prefers a system Python.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEngine } from "../../src/action/engine.ts";
import type { ProcPort } from "../../src/core/ports.ts";
import type { ReportV1 } from "../../src/core/report-types.ts";
import { spawnSyncPort } from "../../src/git/exec.ts";
import { HELPER_FILE } from "../../src/lang/py/helper.ts";
import { prPayload, runStep, stepEnv } from "../harness/action.ts";
import { barePath } from "../harness/bare-path.ts";
import { createFixtureRepo, type FixtureRepo } from "../harness/fixture-repo.ts";
import { hookRepo, readLastReport, stdoutJson, stop } from "../harness/hook.ts";
import { testPython } from "../harness/python.ts";
import { runAsync } from "../harness/run-cli.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) {
    c();
  }
});

/** Under CI a missing Python 3.10+ is a failure, never a skip (QA, C13). */
const SKIP_PY = testPython() === null && process.env["CI"] === undefined;
function requirePython(): string {
  const python = testPython();
  if (python === null) {
    throw new Error("CI needs a Python 3.10 or newer: set WOULDFAIL_TEST_PYTHONS");
  }
  return python;
}

const CRASH = "def test_crash():\n    assert 'crash the helper' != ''\n";
const STALL = "def test_stall():\n    assert 'stall the helper' != ''\n";
const b64 = (text: string) => Buffer.from(text).toString("base64");

const SPEC = {
  base: {
    "pyproject.toml": '[project]\nname = "p"\nversion = "0"\n',
    "wouldfail.config.json": '{ "mode": "gate" }\n',
    "pkg/a.py": "def f(x):\n    return x + 1\n",
    "tests/test_a.py": "from pkg.a import f\n\n\ndef test_f():\n    assert f(1) == 2\n",
  },
  head: {
    // An honest edit: with the two broken files unread, nothing else can decide the run.
    "tests/test_a.py":
      "from pkg.a import f\n\n\ndef test_f():\n    assert f(1) == 2\n    assert f(2) == 3\n",
    "tests/test_crash.py": CRASH,
    "tests/test_stall.py": STALL,
  },
};

/** A python3 that runs the real one, except that a helper call carrying a marked file breaks. */
function breakingPython(real: string): string {
  const dir = barePath(null, cleanups);
  const script = join(dir, "python3");
  writeFileSync(
    script,
    [
      "#!/bin/bash",
      `case "$3" in *${HELPER_FILE}) ;; *) exec ${JSON.stringify(real)} "$@" ;; esac`,
      'in="$(mktemp)"; cat > "$in"',
      `if grep -q ${JSON.stringify(b64(CRASH))} "$in"; then rm -f "$in"; exit 1; fi`,
      `if grep -q ${JSON.stringify(b64(STALL))} "$in"; then rm -f "$in"; exec sleep 60; fi`,
      `${JSON.stringify(real)} "$@" < "$in"; code=$?; rm -f "$in"; exit $code`,
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  return dir;
}

/** The same breakage through the Action's process port. */
function breakingProc(): ProcPort {
  return {
    run(file, args, options) {
      const input = String(options.input ?? "");
      if (args[2]?.endsWith(HELPER_FILE) === true) {
        const base = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), durationMs: 1 };
        if (input.includes(b64(CRASH))) {
          return { ...base, status: 1, signal: null, spawnError: null };
        }
        if (input.includes(b64(STALL))) {
          return { ...base, status: null, signal: "SIGTERM", spawnError: "spawnSync ETIMEDOUT" };
        }
      }
      return spawnSyncPort.run(file, args, options);
    },
  };
}

function expectBothFiles(report: ReportV1, label: string): void {
  expect(report.summary.verdict, label).toBe("error");
  expect(report.summary.error?.causes, label).toContain("WF-E327");
  expect(report.summary.error?.causes, label).not.toContain("WF-E326");
  const detail = report.summary.error?.details.find((d) => d.code === "WF-E327");
  expect(detail?.class, label).toBe("repo");
  expect(detail?.message, label).toContain(
    "tests/test_crash.py made the Python helper fail or time out",
  );
  expect(detail?.message, label).toContain(
    "tests/test_stall.py made the Python helper fail or time out",
  );
  expect(detail?.message, label).not.toContain("tests/test_a.py");
}

function repo(hook: boolean): FixtureRepo {
  const r = hook ? hookRepo(SPEC) : createFixtureRepo(SPEC);
  cleanups.push(() => r.cleanup());
  return r;
}

describe("a test file that breaks the Python helper is WF-E327, class repo", () => {
  it.skipIf(SKIP_PY)(
    "CLI",
    async () => {
      const r = repo(false);
      const path = breakingPython(requirePython());
      const out = await runAsync(["main...feature", "--format", "json"], r.dir, {
        PATH: path,
        HOME: r.home,
      });
      expect(out.code, out.stderr).toBe(3);
      expectBothFiles(JSON.parse(out.stdout) as ReportV1, out.stderr);
    },
    120_000,
  );

  it.skipIf(SKIP_PY)(
    "hook: blocks and names both files",
    async () => {
      const r = repo(true);
      const path = breakingPython(requirePython());
      const result = await stop(r, { env: { PATH: path, HOME: r.home } });
      const out = stdoutJson(result);
      expect(out.decision, result.log).toBe("block");
      expect(out.reason ?? "").toContain("WF-E327");
      expectBothFiles(readLastReport(r), result.log);
    },
    120_000,
  );

  it.skipIf(SKIP_PY)(
    "Action, gate mode: the job fails",
    async () => {
      const r = repo(false);
      r.git(["checkout", "-q", "feature"]);
      const step = stepEnv({
        event: "pull_request",
        payload: prPayload({ base: r.baseSha, head: r.headSha }),
        inputs: { mode: "analyze" },
        workspace: r.dir,
        extra: { HOME: r.home, PATH: barePath(requirePython(), cleanups) },
      });
      cleanups.push(() => step.cleanup());
      const proc = breakingProc();
      const result = await runStep(step, {
        ...defaultEngine,
        scope: (request) => defaultEngine.scope({ ...request, proc }),
        run: (request) => defaultEngine.run({ ...request, proc }),
      });
      const label = `${result.stderr}\n${result.stdout}`;
      const report = JSON.parse(
        readFileSync(join(step.temp, "wouldfail", "results.json"), "utf8"),
      ) as ReportV1;
      expectBothFiles(report, label);
      expect(result.code, label).not.toBe(0);
    },
    120_000,
  );
});

// The facts port's retry (watchdog finding 1): when the one helper call for every file fails, each
// file is read alone under a shared cap. A file that breaks the helper is skipped with that reason,
// a file not reached before the cap is skipped as not reached, and every other file is read.
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { nodeFs } from "../../../../src/core/fs-port.ts";
import type { ProcPort } from "../../../../src/core/ports.ts";
import { spawnSyncPort } from "../../../../src/git/exec.ts";
import {
  FACTS_RETRY_MS,
  HELPER_FAILED_ON,
  HELPER_NOT_REACHED,
  pythonFactsPort,
} from "../../../../src/lang/py/facts-port.ts";
import { HELPER_FILE } from "../../../../src/lang/py/helper.ts";
import { testPython } from "../../../harness/python.ts";

const SKIP_PY = testPython() === null && process.env["CI"] === undefined;
const BAD = "def test_bad():\n    assert 'bad' != ''\n";
const file = (name: string, text: string) => ({
  key: `head\0${name}`,
  name,
  bytes: Buffer.from(text),
});
const GOOD = "def test_ok():\n    assert 1 == 1\n";

/** Real spawns, except that a helper call carrying BAD crashes; `calls` counts helper calls. */
function proc(calls: { n: number }): ProcPort {
  return {
    run(binary, args, options) {
      if (args[2]?.endsWith(HELPER_FILE) === true) {
        calls.n += 1;
        if (String(options.input ?? "").includes(Buffer.from(BAD).toString("base64"))) {
          return {
            status: 1,
            signal: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("Traceback: boom"),
            spawnError: null,
            durationMs: 1,
          };
        }
      }
      return spawnSyncPort.run(binary, args, options);
    },
  };
}

function port(now: () => number, calls: { n: number }) {
  const python = testPython();
  if (python === null) {
    throw new Error("CI needs a Python 3.10 or newer: set WOULDFAIL_TEST_PYTHONS");
  }
  const p = pythonFactsPort({ fs: nodeFs, proc: proc(calls), python, cwd: tmpdir(), now });
  expect(p).not.toBeNull();
  return p as NonNullable<typeof p>;
}

describe.skipIf(SKIP_PY)("facts port retry", () => {
  it("the file that breaks the helper is skipped with that reason; the others are read", () => {
    const calls = { n: 0 };
    const out = port(() => 0, calls).facts([
      file("tests/test_a.py", GOOD),
      file("tests/test_bad.py", BAD),
      file("tests/test_c.py", GOOD),
    ]);
    expect(out.get("head\0tests/test_a.py")?.kind).toBe("ok");
    expect(out.get("head\0tests/test_c.py")?.kind).toBe("ok");
    const bad = out.get("head\0tests/test_bad.py");
    expect(bad).toMatchObject({ kind: "skipped", reason: "parse-error" });
    expect(bad?.kind === "skipped" ? bad.detail : "").toMatch(
      new RegExp(`^${HELPER_FAILED_ON} \\(.*helper-crash`),
    );
  });

  it("files not reached before the cap are skipped as not reached, never left out", () => {
    const calls = { n: 0 };
    // Each reading of the clock moves past half the cap: the first retry starts, the rest do not.
    let t = 0;
    const now = () => {
      t += FACTS_RETRY_MS / 2 + 1;
      return t;
    };
    const files = [
      file("tests/test_bad.py", BAD),
      file("tests/test_b.py", GOOD),
      file("tests/test_c.py", GOOD),
    ];
    const out = port(now, calls).facts(files);
    expect(out.size).toBe(3);
    expect(out.get("head\0tests/test_c.py")).toEqual({
      kind: "skipped",
      reason: "parse-error",
      detail: HELPER_NOT_REACHED,
    });
    // Batch call (with its version check), then only the retries that fit.
    expect(calls.n).toBeLessThan(2 + 2 * files.length);
  });
});

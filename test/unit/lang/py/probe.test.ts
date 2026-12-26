import { describe, expect, it } from "vitest";
import type { WouldfailError } from "../../../../src/core/errors.ts";
import type { ProcOptions, ProcPort, ProcResult } from "../../../../src/core/ports.ts";
import {
  atLeast,
  checkFloors,
  ENV_PROBE,
  type PythonEnvironment,
  probeEnvironment,
} from "../../../../src/lang/py/interpreter.ts";

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: ProcOptions;
}

function fakeProc(answer: (call: Call) => Partial<ProcResult>): ProcPort & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run(file, args, options) {
      const call = { file, args, options };
      calls.push(call);
      return {
        status: 0,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        spawnError: null,
        durationMs: 1,
        ...answer(call),
      };
    },
  };
}

describe("environment probe and floors", () => {
  const env = (over: Partial<PythonEnvironment>): PythonEnvironment => ({
    python: "/repo/.venv/bin/python",
    version: [3, 12, 1],
    implementation: "cpython",
    pytest: "8.4.2",
    xdist: false,
    cov: false,
    randomly: false,
    pytestPlugins: [],
    ...over,
  });

  it("runs with -I, never -S, from the temp dir, and never imports pytest (TC-SCP-034)", () => {
    const answer = {
      python: [3, 12, 1],
      implementation: "cpython",
      pytest: "8.4.2",
      xdist: "3.6.1",
      cov: null,
      randomly: "3.15.0",
      plugins: ["xdist", "randomly"],
    };
    const proc = fakeProc(() => ({ stdout: Buffer.from(JSON.stringify(answer)) }));
    const result = probeEnvironment("/repo/.venv/bin/python", {
      proc,
      tmpDir: "/tmp/run",
      env: {},
    });
    expect(proc.calls[0]?.args.slice(0, 2)).toEqual(["-I", "-c"]);
    expect(proc.calls[0]?.args).not.toContain("-S");
    expect(proc.calls[0]?.options.cwd).toBe("/tmp/run");
    expect(ENV_PROBE).not.toMatch(/import pytest|__import__\(.pytest/);
    expect(result).toMatchObject({ pytest: "8.4.2", xdist: true, cov: false, randomly: true });
  });

  it("enforces Python >= 3.10 and pytest >= 7.4 (TC-SCP-037, TC-SCP-031, TC-ERR-001c)", () => {
    const code = (fn: () => void): string => {
      try {
        fn();
      } catch (error) {
        return `${(error as WouldfailError).code}: ${(error as Error).message}`;
      }
      return "ok";
    };
    expect(code(() => checkFloors(env({ version: [3, 9, 6] })))).toMatch(
      /^WF-E304: Python >=3\.10 required, found 3\.9\.6/,
    );
    expect(code(() => checkFloors(env({ pytest: "6.2.5" })))).toMatch(
      /^WF-E304: pytest >=7\.4 required, found 6\.2/,
    );
    expect(code(() => checkFloors(env({ pytest: "7.4.0" })))).toBe("ok");
    expect(code(() => checkFloors(env({ pytest: "10.0.0rc1" })))).toBe("ok");
    // P4-E5 (PLAN §3.6.23): generation only skips the pytest floor, never the Python one.
    expect(code(() => checkFloors(env({ pytest: null }), "python3", false))).toBe("ok");
    expect(code(() => checkFloors(env({ pytest: "6.2.5" }), "python3", false))).toBe("ok");
    expect(code(() => checkFloors(env({ version: [3, 9, 6] }), "python3", false))).toMatch(
      /WF-E304/,
    );
    expect(code(() => checkFloors(env({ pytest: null })))).toMatch(
      /^WF-E305: pytest is not installed/,
    );
  });

  it("the WF-E305 fix line names the install command, without an absolute path (TC-SCP-032, m2)", () => {
    const hint = (display?: string): string => {
      try {
        checkFloors(env({ pytest: null }), display);
      } catch (error) {
        return (error as WouldfailError).hint;
      }
      return "";
    };
    expect(hint(".venv/bin/python")).toContain(".venv/bin/python -m pip install pytest");
    expect(hint()).toBe(
      "install it with `python -m pip install pytest`, or pass `--python <path>` to an interpreter that has it",
    );
  });

  it("maps a failed or garbled probe to WF-E305", () => {
    const failing = fakeProc(() => ({ status: 1 }));
    expect(() => probeEnvironment("/x/python", { proc: failing, tmpDir: "/t", env: {} })).toThrow(
      /could not be run/,
    );
    const missing = fakeProc(() => ({ status: null, spawnError: "ENOENT" }));
    expect(() => probeEnvironment("/x/python", { proc: missing, tmpDir: "/t", env: {} })).toThrow(
      /ENOENT/,
    );
    const garbled = fakeProc(() => ({ stdout: Buffer.from("SyntaxError") }));
    expect(() => probeEnvironment("/x/python", { proc: garbled, tmpDir: "/t", env: {} })).toThrow(
      /did not answer the probe/,
    );
  });

  it("compares versions numerically", () => {
    expect(atLeast([3, 10], [3, 10])).toBe(true);
    expect(atLeast([3, 9, 99], [3, 10])).toBe(false);
    expect(atLeast([4], [3, 10])).toBe(true);
    expect(atLeast([7, 10], [7, 4])).toBe(true);
  });
});

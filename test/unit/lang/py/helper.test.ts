import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../../src/core/errors.ts";
import type {
  FileStat,
  FsPort,
  ProcOptions,
  ProcPort,
  ProcResult,
} from "../../../../src/core/ports.ts";
import {
  findPythonAsset,
  helperArgv,
  PythonHelper,
  spliceBytes,
} from "../../../../src/lang/py/helper.ts";
import type { PythonEnvironment } from "../../../../src/lang/py/interpreter.ts";

const ENV: PythonEnvironment = {
  python: "/home/qa-user/proj/.venv/bin/python",
  version: [3, 12, 13],
  implementation: "cpython",
  pytest: "8.4.2",
  xdist: false,
  cov: false,
  randomly: false,
  pytestPlugins: [],
};

const VERSION = { ok: true, protocol: 3, python: [3, 12, 13], commands: [] };

type Answer = Partial<ProcResult> | Record<string, unknown>;

/** A fake process port that answers per helper command (`version`, `mutants`, ...). */
function proc(
  answers: Readonly<Record<string, Answer>>,
  seen: { args?: readonly string[]; options?: ProcOptions; commands?: string[] } = {},
): ProcPort {
  return {
    run(file, args, options) {
      const command = (JSON.parse(String(options.input)) as { command: string }).command;
      seen.args = [file, ...args];
      seen.options = options;
      seen.commands = [...(seen.commands ?? []), command];
      const answer = answers[command] ?? { ok: false, error: { code: "x", message: "y" } };
      const isResult = "status" in answer || "spawnError" in answer || "signal" in answer;
      return {
        status: 0,
        signal: null,
        stdout: Buffer.from(isResult ? "" : JSON.stringify(answer)),
        stderr: Buffer.alloc(0),
        spawnError: null,
        durationMs: 1,
        ...(isResult ? (answer as Partial<ProcResult>) : {}),
      };
    },
  };
}

const deps = {
  environment: ENV,
  helperPath: "/pkg/python/wouldfail_helper.py",
  cwd: "/tmp/run",
  env: {},
};

function failure(fn: () => unknown): WouldfailError {
  try {
    fn();
  } catch (error) {
    if (error instanceof WouldfailError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a WouldfailError");
}

const b64 = (text: string) => Buffer.from(text).toString("base64");
const SOURCE = Buffer.from("def f(a, b):\n    return a <= b\n");
const at = SOURCE.indexOf("<=");
const MUTANT = {
  operator: "boundary",
  start: at,
  end: at + 2,
  original: "<=",
  replacement: "<",
  originalBytes: b64("<="),
  replacementBytes: b64("<"),
  line: 2,
  column: 14,
  endLine: 2,
  endColumn: 16,
  anchor: { line: 2, endLine: 2 },
  site: { line: 2, endLine: 2 },
  function: "f",
  anchorText: "a <= b",
  status: null,
  statusReason: null,
  duplicateOf: null,
};
const mutantsAnswer = (mutants: unknown[]) => ({
  ok: true,
  skipped: null,
  encoding: "utf-8",
  bom: false,
  dropped: 0,
  executable: true,
  mutants,
});

describe("PythonHelper process handling", () => {
  it("spawns `<python> -I -S <helper>` with JSON on stdin, a cap and a timeout", () => {
    const seen: { args?: readonly string[]; options?: ProcOptions } = {};
    const spawned: (readonly string[])[] = [];
    const helper = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION }, seen),
      onSpawn: (argv) => spawned.push(argv),
    });
    helper.version();
    expect(seen.args).toEqual([ENV.python, "-I", "-S", "/pkg/python/wouldfail_helper.py"]);
    expect(helperArgv("/py", "/h.py")).toEqual(["/py", "-I", "-S", "/h.py"]);
    expect(spawned).toEqual([seen.args]);
    expect(seen.options?.cwd).toBe("/tmp/run");
    expect(seen.options?.input).toBe('{"command":"version"}');
    expect(seen.options?.timeoutMs).toBe(120_000);
    expect(seen.options?.maxBuffer).toBe(64 * 1024 * 1024);
  });

  it("checks once, before the first file command, that the helper runs under the probed Python (P4-W3)", () => {
    const seen: { commands?: string[] } = {};
    const helper = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION, testblocks: { ok: true, skipped: null, tests: [] } }, seen),
    });
    helper.testblocks("/x.py");
    helper.testblocks("/y.py");
    expect(seen.commands).toEqual(["version", "testblocks", "testblocks"]);
    const other = new PythonHelper({
      ...deps,
      proc: proc({ version: { ...VERSION, python: [3, 9, 6] } }),
    });
    const error = failure(() => other.testblocks("/x.py"));
    expect(error.code).toBe("WF-E305");
    expect(error.message).toMatch(/answered as Python 3\.9\.6, but the probe found 3\.12\.13/);
  });

  it("refuses another protocol version", () => {
    const helper = new PythonHelper({
      ...deps,
      proc: proc({ version: { ...VERSION, protocol: 1 } }),
    });
    expect(failure(() => helper.version()).message).toMatch(/protocol 1, expected 3/);
  });

  it("WF-E322 names the command, the file and the time it had; our limit is told from an outside kill", () => {
    const run = (result: Partial<ProcResult>) =>
      failure(() =>
        new PythonHelper({ ...deps, proc: proc({ version: VERSION, mutants: result }) }).mutants(
          "/repo/pkg/x.py",
          SOURCE,
          { changedLines: null },
        ),
      );
    // Our own limit: the port reports ETIMEDOUT, then sends SIGTERM.
    const ours = run({
      status: null,
      signal: "SIGTERM",
      spawnError: "spawn ETIMEDOUT",
      durationMs: 120_400,
      stderr: Buffer.from("secret-token-in-stderr\n"),
    });
    expect(ours.details?.["reason"]).toBe("helper-timeout");
    expect(ours.message).toContain("`mutants` on x.py took longer than wouldfail's 120 s limit");
    expect(ours.message).toContain("after 120 s");
    expect(ours.hint).toContain("--concurrency");
    // A SIGTERM with no timeout of ours came from outside wouldfail: another cause, another hint.
    const outside = run({ status: null, signal: "SIGTERM", durationMs: 900 });
    expect(outside.details?.["reason"]).toBe("helper-crash");
    expect(outside.message).toContain(
      "`mutants` on x.py was killed by SIGTERM from outside wouldfail",
    );
    expect(outside.hint).toContain("check what sends that signal");
    // Neither carries the helper's stderr or any file contents.
    for (const e of [ours, outside]) {
      expect(e.message).not.toContain("secret-token");
      expect(e.message).not.toContain(SOURCE.toString("utf8").slice(0, 12));
    }
  });

  it("a helper failure on a file is WF-E322 with a reason, never exit 4 (P4-W4 M4)", () => {
    const cases: [Partial<ProcResult>, string][] = [
      [
        { status: null, signal: "SIGTERM", spawnError: "spawnSync /py ETIMEDOUT" },
        "helper-timeout",
      ],
      [{ status: null, spawnError: "spawnSync /py ENOBUFS" }, "helper-output-limit"],
      [{ status: 1, stderr: Buffer.from("Traceback\nMemoryError\n") }, "helper-crash"],
      [{ status: null, signal: "SIGKILL" }, "helper-crash"],
    ];
    for (const [result, reason] of cases) {
      const helper = new PythonHelper({
        ...deps,
        proc: proc({ version: VERSION, mutants: result }),
      });
      const error = failure(() => helper.mutants("/x.py", SOURCE, { changedLines: null }));
      expect(error.code).toBe("WF-E322");
      expect(error.details?.["reason"]).toBe(reason);
      expect(error.exitCode).toBe(3);
    }
  });

  it("outside a file command a crash is still a wouldfail bug (WF-E401)", () => {
    const crash = new PythonHelper({ ...deps, proc: proc({ version: { status: 1 } }) });
    expect(failure(() => crash.version())).toMatchObject({ code: "WF-E401" });
  });

  it("an interpreter that cannot start is WF-E305, named without its absolute path (m2)", () => {
    const missing = new PythonHelper({
      ...deps,
      display: ".venv/bin/python",
      proc: proc({ version: { status: null, spawnError: "spawn ENOENT" } }),
    });
    const error = failure(() => missing.version());
    expect(error.code).toBe("WF-E305");
    expect(error.message).toContain(".venv/bin/python");
    expect(error.message).not.toContain("/home/qa-user");
    const defaulted = new PythonHelper({
      ...deps,
      proc: proc({ version: { status: null, spawnError: "spawn ENOENT" } }),
    });
    expect(failure(() => defaulted.version()).message).not.toContain("/home/qa-user");
  });

  it("an exit-2 answer carries the helper's own error", () => {
    const answer = { ok: false, error: { code: "io-error", message: "No such file" } };
    const helper = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION, testblocks: { ...answer, status: 2 } as never }),
    });
    expect(failure(() => helper.testblocks("/x.py")).code).toBe("WF-E401");
  });

  it("checks every span and every duplicate against the caller's bytes (m6)", () => {
    const ok = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION, mutants: mutantsAnswer([MUTANT]) }),
    });
    const result = ok.mutants("/x.py", SOURCE, { changedLines: null });
    expect(
      result.skipped === null && spliceBytes(SOURCE, result.mutants[0] as never).toString(),
    ).toBe("def f(a, b):\n    return a < b\n");
    const stale = new PythonHelper({
      ...deps,
      proc: proc({
        version: VERSION,
        mutants: mutantsAnswer([{ ...MUTANT, originalBytes: b64(">=") }]),
      }),
    });
    expect(failure(() => stale.mutants("/x.py", SOURCE, { changedLines: null })).message).toMatch(
      /does not match/,
    );
    const fakeDup = { ...MUTANT, replacement: ">", replacementBytes: b64(">"), duplicateOf: 0 };
    const dup = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION, mutants: mutantsAnswer([MUTANT, fakeDup]) }),
    });
    expect(failure(() => dup.mutants("/x.py", SOURCE, { changedLines: null })).message).toMatch(
      /not a duplicate/,
    );
    const clampOnConstant = {
      ...MUTANT,
      operator: "constant",
      status: "equivalent",
      statusReason: "pattern:clamp",
    };
    const clamp = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION, mutants: mutantsAnswer([clampOnConstant]) }),
    });
    expect(failure(() => clamp.mutants("/x.py", SOURCE, { changedLines: null })).message).toMatch(
      /pattern:clamp on constant/,
    );
  });

  it("asks for deferred validation by default (M4)", () => {
    const seen: { options?: ProcOptions } = {};
    const helper = new PythonHelper({
      ...deps,
      proc: proc({ version: VERSION, mutants: mutantsAnswer([]) }, seen),
    });
    helper.mutants("/x.py", SOURCE, { changedLines: [2] });
    expect(JSON.parse(String(seen.options?.input))).toMatchObject({
      validate: false,
      changedLines: [2],
    });
    helper.mutants("/x.py", SOURCE, { changedLines: null, validate: true });
    expect(JSON.parse(String(seen.options?.input))).toMatchObject({ validate: true });
  });
});

describe("findPythonAsset (m4)", () => {
  function fs(files: Readonly<Record<string, string>>): FsPort {
    const stat = (p: string): FileStat | null =>
      p in files ? { kind: "file", size: 1, mode: 0o644 } : null;
    return {
      readFile: (p) => (p in files ? Buffer.from(files[p] ?? "") : null),
      lstat: stat,
      realpath: (p) => p,
      writeFile: () => undefined,
      remove: () => undefined,
      mkdirp: () => undefined,
      rename: () => undefined,
    };
  }

  it("looks only in wouldfail's own package", () => {
    const own = '{"name": "wouldfail"}';
    expect(
      findPythonAsset(
        fs({ "/n/wouldfail/package.json": own, "/n/wouldfail/python/h.py": "" }),
        "/n/wouldfail/dist",
        "h.py",
      ),
    ).toBe("/n/wouldfail/python/h.py");
    // A project's own python/ or another package above is never picked.
    const hostile = fs({
      "/repo/package.json": '{"name": "app"}',
      "/repo/python/h.py": "",
      "/repo/node_modules/wouldfail/package.json": own,
    });
    expect(() => findPythonAsset(hostile, "/repo/node_modules/wouldfail/dist", "h.py")).toThrow(
      /missing/,
    );
    expect(() => findPythonAsset(fs({ "/a/package.json": "{bad" }), "/a/b", "h.py")).toThrow(
      WouldfailError,
    );
  });
});

import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../../src/core/errors.ts";
import type { FsPort } from "../../../../src/core/ports.ts";
import {
  batchFor,
  type HelperPort,
  PythonGenerator,
  VALIDATE_BATCH,
} from "../../../../src/lang/py/generate.ts";
import type { PyMutantsResult } from "../../../../src/lang/py/protocol.ts";

const fs = {
  mkdirp: () => undefined,
  writeFile: () => undefined,
} as unknown as FsPort;

const OPTIONS = { operators: new Set(["boundary"] as const), skipCalls: [] };
const EMPTY: PyMutantsResult = {
  skipped: null,
  encoding: "utf-8",
  bom: false,
  dropped: 0,
  executable: true,
  mutants: [],
};

function helper(asyncResult: (path: string) => Promise<PyMutantsResult | null>) {
  const calls = { sync: 0, async: 0 };
  const port: HelperPort = {
    mutants: () => {
      calls.sync++;
      return EMPTY;
    },
    validate: () => [],
    mutantsAsync: (path) => {
      calls.async++;
      return asyncResult(path);
    },
  };
  return { port, calls };
}

describe("PythonGenerator.prepare (P4-F3)", () => {
  const bytes = Buffer.from("def f(a):\n    return a > 1\n");

  it("runs the helper ahead of generate, which then reuses the answer", async () => {
    const { port, calls } = helper(async () => EMPTY);
    const gen = new PythonGenerator({ helper: port, fs, scratch: "/s" });
    const ok = await gen.prepare(
      [{ path: "a.py", bytes, changed: [2] }],
      OPTIONS,
      new AbortController().signal,
    );
    expect(ok).toBe(true);
    expect(gen.generate("a.py", bytes.toString(), [2], OPTIONS, bytes).kind).toBe("ok");
    expect(calls).toEqual({ sync: 0, async: 1 });
    // Different changed lines: not the prepared answer.
    gen.generate("a.py", bytes.toString(), [1], OPTIONS, bytes);
    expect(calls.sync).toBe(1);
  });

  it("stops when aborted, and replays a helper failure without a second spawn", async () => {
    const abort = new AbortController();
    const stopped = helper(async () => {
      abort.abort();
      return null;
    });
    const gen = new PythonGenerator({ helper: stopped.port, fs, scratch: "/s" });
    const files = [
      { path: "a.py", bytes, changed: [2] },
      { path: "b.py", bytes, changed: [2] },
    ];
    expect(await gen.prepare(files, OPTIONS, abort.signal)).toBe(false);
    expect(stopped.calls.async).toBe(1);
    const failing = helper(async () => {
      throw new WouldfailError("WF-E322", "boom", undefined, { reason: "helper-timeout" });
    });
    const gen2 = new PythonGenerator({ helper: failing.port, fs, scratch: "/s" });
    expect(await gen2.prepare(files.slice(0, 1), OPTIONS, new AbortController().signal)).toBe(true);
    expect(gen2.generate("a.py", bytes.toString(), [2], OPTIONS, bytes).kind).toBe("parse-error");
    expect(gen2.failures.get("a.py")).toBe("helper-timeout");
    expect(failing.calls.sync).toBe(0);
  });

  it("keeps validate batches short for large files", () => {
    expect(batchFor("x".repeat(1000))).toBe(VALIDATE_BATCH);
    expect(batchFor("x".repeat(400_000))).toBe(5);
    expect(batchFor("x".repeat(5_000_000))).toBe(4);
  });
});

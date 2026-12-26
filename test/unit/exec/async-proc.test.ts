import { describe, expect, it } from "vitest";
import { asyncProcPort } from "../../../src/exec/spawn.ts";

const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
const node = process.execPath;

describe("asyncProcPort (P4-F3)", () => {
  it("passes input and returns output and status", async () => {
    const r = await asyncProcPort.run(node, ["-e", "process.stdin.pipe(process.stdout)"], {
      cwd: process.cwd(),
      env,
      input: "hello",
    });
    expect(r).toMatchObject({ status: 0, signal: null, spawnError: null });
    expect(r.stdout.toString()).toBe("hello");
  });

  it("an abort kills the child at once", async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = asyncProcPort.run(node, ["-e", "setTimeout(() => {}, 60000)"], {
      cwd: process.cwd(),
      env,
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 200);
    const r = await pending;
    expect(r.spawnError).toBe("aborted");
    expect(r.signal).toBe("SIGKILL");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("reports a timeout as ETIMEDOUT and an overflow as maxBuffer, like spawnSync", async () => {
    const slow = await asyncProcPort.run(node, ["-e", "setTimeout(() => {}, 60000)"], {
      cwd: process.cwd(),
      env,
      timeoutMs: 200,
    });
    expect(slow.spawnError).toMatch(/ETIMEDOUT/);
    const big = await asyncProcPort.run(node, ["-e", "process.stdout.write('x'.repeat(100000))"], {
      cwd: process.cwd(),
      env,
      maxBuffer: 1000,
    });
    expect(big.spawnError).toMatch(/maxBuffer/);
    const missing = await asyncProcPort.run("/nonexistent/binary", [], { cwd: process.cwd(), env });
    expect(missing.spawnError).toMatch(/ENOENT/);
    expect(missing.status).toBeNull();
  });
});

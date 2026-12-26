/**
 * PLAN §3.6.23: the deadline is hard. Once a run is stopped (its timeout or the global deadline),
 * `runOne` returns within the kill grace plus a short settle time, whatever the child does: ignore
 * SIGTERM, leave grandchildren holding its pipes, or never finish exiting.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChildHandle, SpawnOutcome, SpawnPort } from "../../src/core/ports.ts";
import { procTableFor } from "../../src/exec/procs.ts";
import { nodeSpawnPort } from "../../src/exec/spawn.ts";
import { Supervisor, TERM_GRACE_MS } from "../../src/exec/supervisor.ts";
import { KILL_SETTLE_MS, runOne } from "../../src/runners/run-one.ts";

const marker = { name: "_TESTMARKR", value: "v1" };

function input(over: Partial<Parameters<typeof runOne>[0]> = {}) {
  return {
    file: process.execPath,
    args: [] as string[],
    cwd: tmpdir(),
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 0,
    signal: new AbortController().signal,
    marker,
    tailBytes: 1024,
    ...over,
  };
}

/** A child that never finishes exiting, whatever it is sent. */
function stuckPort(signals: string[]): SpawnPort {
  return {
    spawn(): ChildHandle {
      return {
        pid: 999_999,
        done: new Promise<SpawnOutcome>(() => undefined),
        killGroup: (signal) => signals.push(signal),
        write: () => undefined,
        closeStdin: () => undefined,
        unref: () => undefined,
      };
    },
  };
}

describe("runOne: the deadline is hard (§3.6.23)", () => {
  it("a timed-out child that never exits: back within grace plus settle, as a SIGKILL", async () => {
    const signals: string[] = [];
    const started = Date.now();
    const result = await runOne(input({ timeoutMs: 50 }), {
      spawn: stuckPort(signals),
      supervisor: null,
    });
    const took = Date.now() - started;
    expect(result.timedOut).toBe(true);
    expect(result.outcome.signal).toBe("SIGKILL");
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
    expect(took).toBeLessThan(50 + TERM_GRACE_MS + KILL_SETTLE_MS + 2_000);
  }, 30_000);

  it("the global deadline: SIGKILL at once, back within the settle time", async () => {
    const signals: string[] = [];
    const controller = new AbortController();
    const started = Date.now();
    const pending = runOne(input({ signal: controller.signal }), {
      spawn: stuckPort(signals),
      supervisor: null,
    });
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(signals[0]).toBe("SIGKILL");
    expect(Date.now() - started).toBeLessThan(50 + KILL_SETTLE_MS + 2_000);
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "a real child that ignores SIGTERM and leaves a grandchild holding its pipes",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "wf-runone-"));
      const pidFile = join(dir, "grandchild.pid");
      // The child ignores SIGTERM, starts a detached grandchild in its own session that keeps
      // the inherited stdout/stderr open, and then spins.
      const script = `
        process.on("SIGTERM", () => {});
        const { spawn } = require("node:child_process");
        const g = spawn("/bin/sleep", ["30"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
        require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
        setInterval(() => {}, 1000);
      `;
      const table = procTableFor(process.platform, nodeSpawnPort, () => true);
      const supervisor = table === null ? null : new Supervisor({ table });
      const started = Date.now();
      try {
        const result = await runOne(input({ args: ["-e", script], timeoutMs: 500 }), {
          spawn: nodeSpawnPort,
          supervisor,
        });
        const took = Date.now() - started;
        expect(result.timedOut).toBe(true);
        expect(took).toBeLessThan(500 + TERM_GRACE_MS + 2 * KILL_SETTLE_MS + 3_000);
      } finally {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // Already gone (the Linux session sweep takes it).
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

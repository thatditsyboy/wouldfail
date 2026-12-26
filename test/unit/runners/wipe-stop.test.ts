// Watchdog follow-up on state-reset: when the reset before a run refused anything, the spawn
// step stops with WF-E330 (repo class, nothing measured), naming the paths relative to the
// sandbox root, and never spawns the runner.
import { describe, expect, it, vi } from "vitest";

const spawned: unknown[] = [];
let refused: string[] = [];

vi.mock("../../../src/sandbox/space.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/sandbox/space.ts")>();
  return { ...real, beforeRun: () => ({ removed: [], restored: [], refused }) };
});
vi.mock("../../../src/runners/run-one.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/run-one.ts")>();
  return {
    ...real,
    runOne: async (input: unknown) => {
      spawned.push(input);
      throw new Error("spawned");
    },
  };
});

const { spawnRunner, ExecutionStop } = await import("../../../src/runners/run-context.ts");

const run = {
  hex: () => "0".repeat(16),
  marker: { name: "_MARKER0001" },
  node: "/usr/bin/node",
  nodeArgs: [],
  childEnv: () => ({ PATH: "/bin" }),
  input: { repo: "/repo" },
  deps: { fs: {} },
  deadline: { signal: new AbortController().signal },
  // The count of test processes started (f619b93e, WF-W212).
  spawned: { count: 0 },
  obsoleteSnapshots: new Set(),
};
const sandbox = { index: 0, dir: "/sb/0/w", root: "/sb/0" };
const job = { pkg: "", cmd: null, resolved: { runner: "vitest" } };

describe("a refused reset stops the run", () => {
  it("WF-E330, repo class, the paths relative to the sandbox root, and no spawn", async () => {
    refused = ["/sb/0/t/oracle", "/sb/0/w/conftest.py"];
    spawned.length = 0;
    // The stop comes before any spawn, so it is thrown, not a rejected promise.
    let error: unknown = null;
    try {
      await spawnRunner(run as never, sandbox as never, job as never, [], {}, 1_000);
    } catch (e: unknown) {
      error = e;
    }
    expect(error).toBeInstanceOf(ExecutionStop);
    const failure = (error as InstanceType<typeof ExecutionStop>).failure;
    expect(failure).toMatchObject({ code: "WF-E330", errorClass: "repo" });
    expect(failure.message).toContain("t/oracle, w/conftest.py");
    expect(failure.message).not.toContain("/sb/0");
    expect(failure.details).toEqual(["t/oracle", "w/conftest.py"]);
    expect(spawned).toEqual([]);
  });

  it("nothing refused: the runner is spawned as before", async () => {
    refused = [];
    spawned.length = 0;
    await expect(
      spawnRunner(run as never, sandbox as never, job as never, [], {}, 1_000),
    ).rejects.toThrow("spawned");
    expect(spawned.length).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import {
  budgetMs,
  median,
  mutantTimeoutMs,
  resolveConcurrency,
  startupMs,
  TIMEOUT_CEILING_MS,
} from "../../../src/exec/limits.ts";
import { deadlineController, runPool, runQueue } from "../../../src/exec/pool.ts";

describe("timeout formula (TC-EXE-022)", () => {
  const base = {
    baselineWallMs: 4000,
    totalFileMs: 6000,
    baselineWorkers: 3,
    selectedFileMs: 1000,
    factor: 3,
    minTimeoutSec: 2,
  };

  it("startup is clamped to 0.5-30 s", () => {
    expect(startupMs({ ...base })).toBe(2000);
    expect(startupMs({ ...base, baselineWallMs: 100 })).toBe(500);
    expect(startupMs({ ...base, baselineWallMs: 100_000, totalFileMs: 0 })).toBe(30_000);
    expect(startupMs({ ...base, baselineWorkers: 0, baselineWallMs: 7000 })).toBe(1000);
  });

  it("DX-1: T = min(120 s, max(minTimeout, startup + factor x selected))", () => {
    // startup 2 s + 3 x 1 s.
    expect(mutantTimeoutMs(base)).toBe(5000);
    // No test time: the 2 s default floor, not the 0.5 s startup floor.
    expect(mutantTimeoutMs({ ...base, selectedFileMs: 0, baselineWallMs: 0 })).toBe(2000);
    expect(mutantTimeoutMs({ ...base, minTimeoutSec: 120, factor: 1 })).toBe(120_000);
    expect(mutantTimeoutMs({ ...base, selectedFileMs: 10_000_000 })).toBe(TIMEOUT_CEILING_MS);
    expect(mutantTimeoutMs({ ...base, factor: 20 })).toBe(22_000);
  });

  it("P4-D9: startup is the larger of the serial and the concurrent figure", () => {
    // Serial 2 s; W starts at once took 3.5 s each: the concurrent figure wins.
    expect(startupMs({ ...base, concurrentStartupMs: 3500 })).toBe(3500);
    expect(mutantTimeoutMs({ ...base, concurrentStartupMs: 3500 })).toBe(6500);
    // A quieter concurrent figure never lowers the serial one; null and absent are unmeasured.
    expect(startupMs({ ...base, concurrentStartupMs: 800 })).toBe(2000);
    expect(startupMs({ ...base, concurrentStartupMs: null })).toBe(2000);
    // Same clamps, and the minTimeout floor still holds.
    expect(startupMs({ ...base, concurrentStartupMs: 90_000 })).toBe(30_000);
    const bare = { ...base, baselineWallMs: 0, selectedFileMs: 0 };
    expect(mutantTimeoutMs({ ...bare, concurrentStartupMs: 1200 })).toBe(2000);
  });

  it("median: odd, even and empty", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("DX-1: the factor scales the selected tests only, never runner startup", () => {
    // 30 s of startup and no test time: 30 s, where the old formula gave 3 x 30 s.
    const slowStart = { ...base, baselineWallMs: 100_000, totalFileMs: 0, selectedFileMs: 0 };
    expect(mutantTimeoutMs(slowStart)).toBe(30_000);
    // Each extra second of selected test time adds exactly `factor` seconds.
    const more = mutantTimeoutMs({ ...base, selectedFileMs: 2000 }) - mutantTimeoutMs(base);
    expect(more).toBe(3000);
  });
});

describe("concurrency (TC-EXE-033, SEC-35, premortem m3)", () => {
  const gib = 1024 ** 3;
  it.each([
    [2, 64 * gib, 1],
    [4, 64 * gib, 3],
    [16, 64 * gib, 8],
    [64, 64 * gib, 8],
    [16, 5 * gib, 2],
    [16, 1 * gib, 1],
    [1, 64 * gib, 1],
  ])("auto with %i CPUs and free memory %d gives %i", (cpus, freeMemory, expected) => {
    const workers = resolveConcurrency("auto", { cpus, freeMemory });
    expect(workers).toBe(expected);
    expect(workers).toBeLessThanOrEqual(Math.max(1, cpus));
  });

  it("an explicit number is clamped to 1..8", () => {
    expect(resolveConcurrency(1, { cpus: 16, freeMemory: 0 })).toBe(1);
    expect(resolveConcurrency(12, { cpus: 16, freeMemory: 0 })).toBe(8);
  });

  it("budget defaults per context (FR-24)", () => {
    expect(budgetMs("cli", null)).toBe(300_000);
    expect(budgetMs("hook", null)).toBe(120_000);
    expect(budgetMs("action", 42)).toBe(42_000);
  });
});

describe("worker pool", () => {
  it("keeps at most W items in flight and returns results in item order", async () => {
    let live = 0;
    let peak = 0;
    const controller = new AbortController();
    const results = await runPool(
      [5, 1, 3, 2, 4],
      { workers: 2, signal: controller.signal },
      async (ms, worker) => {
        live++;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, ms * 5));
        live--;
        return `${ms}@${worker < 2 ? "ok" : "bad"}`;
      },
    );
    expect(peak).toBe(2);
    expect(results.map((r) => (r.kind === "done" ? r.value : null))).toEqual([
      "5@ok",
      "1@ok",
      "3@ok",
      "2@ok",
      "4@ok",
    ]);
  });

  it("items not started at the deadline are reported as not started", async () => {
    const deadline = deadlineController(30);
    const results = await runPool(
      [1, 2, 3, 4],
      { workers: 1, signal: deadline.signal },
      async (n, _w, signal) => {
        await new Promise((r) => setTimeout(r, 25));
        return signal.aborted ? `aborted-${n}` : `done-${n}`;
      },
    );
    deadline.dispose();
    expect(deadline.expired()).toBe(true);
    expect(results[0]).toEqual({ kind: "done", value: "done-1" });
    expect(results.at(-1)).toEqual({ kind: "not-started" });
  });

  it("a parent abort reaches the deadline signal", () => {
    const parent = new AbortController();
    const deadline = deadlineController(10_000, parent.signal);
    parent.abort();
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.expired()).toBe(false);
    deadline.dispose();
  });

  it("rethrows a worker failure after the others settle", async () => {
    const controller = new AbortController();
    await expect(
      runPool([1, 2], { workers: 2, signal: controller.signal }, async (n) => {
        if (n === 2) {
          throw new Error("boom");
        }
        return n;
      }),
    ).rejects.toThrow("boom");
  });
});

describe("worker queue (PR-3A-11)", () => {
  it("an item added at the front runs on the next free worker while the rest continue", async () => {
    const order: string[] = [];
    const controller = new AbortController();
    const results = await runQueue<string, string>(
      ["a", "b", "c", "d"],
      { workers: 2, signal: controller.signal },
      async (item, _worker, _signal, enqueue) => {
        order.push(item);
        await new Promise((r) => setTimeout(r, item === "a" ? 5 : 30));
        if (item === "a") {
          enqueue("a-retry", "front");
        }
        return item.toUpperCase();
      },
    );
    // The re-run starts before c and d, which were queued first, and b keeps running meanwhile.
    expect(order.slice(0, 3)).toEqual(["a", "b", "a-retry"]);
    expect(results.map((r) => [r.item, r.result.kind])).toEqual([
      ["a", "done"],
      ["b", "done"],
      ["c", "done"],
      ["d", "done"],
      ["a-retry", "done"],
    ]);
  });

  it("idle workers wait for work an in-flight item may still add", async () => {
    const controller = new AbortController();
    const seen: number[] = [];
    const results = await runQueue<number, number>(
      [1],
      { workers: 3, signal: controller.signal },
      async (n, worker, _signal, enqueue) => {
        seen.push(worker);
        await new Promise((r) => setTimeout(r, 10));
        if (n < 3) {
          enqueue(n + 1);
        }
        return n;
      },
    );
    expect(results.map((r) => r.item)).toEqual([1, 2, 3]);
    expect(results.every((r) => r.result.kind === "done")).toBe(true);
    expect(seen).toHaveLength(3);
  });

  it("items not started at the deadline are not started; a thrown error stops the queue", async () => {
    const deadline = deadlineController(20);
    const results = await runQueue<number, number>(
      [1, 2, 3],
      { workers: 1, signal: deadline.signal },
      async (n, _w, _s, enqueue) => {
        await new Promise((r) => setTimeout(r, 30));
        enqueue(n * 10, "front");
        return n;
      },
    );
    deadline.dispose();
    expect(results[0]?.result).toEqual({ kind: "done", value: 1 });
    expect(results.slice(1).every((r) => r.result.kind === "not-started")).toBe(true);
    const controller = new AbortController();
    await expect(
      runQueue([1, 2], { workers: 2, signal: controller.signal }, async (n) => {
        if (n === 2) {
          throw new Error("boom");
        }
        return n;
      }),
    ).rejects.toThrow("boom");
  });

  it("an empty queue returns at once", async () => {
    const controller = new AbortController();
    expect(await runQueue([], { workers: 4, signal: controller.signal }, async () => 1)).toEqual(
      [],
    );
  });
});

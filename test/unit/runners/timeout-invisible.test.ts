/**
 * Ruling P4-D14 follow-up: the text canary runs one mutant's selection with the longest planned
 * timeout. That timeout must be invisible to a test: it arms only the kill timer and never reaches
 * the child's argv (runner options included) or environment. Two spawns that differ only in
 * timeout must hand the child exactly the same thing, for vitest and jest.
 */
import { describe, expect, it, vi } from "vitest";
import type { RunOneInput } from "../../../src/runners/run-one.ts";

const spawned: RunOneInput[] = [];
/** The options each spawn's reset step got (state-reset: `beforeRun` before every spawn). */
const resets: Array<{ keepTemp?: boolean }> = [];

// The reset step works on real sandboxes; here only what reaches the child is compared.
vi.mock("../../../src/sandbox/space.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/sandbox/space.ts")>();
  return {
    ...real,
    beforeRun: (_fs: unknown, _repo: unknown, _sandbox: unknown, options = {}) => {
      resets.push(options);
      return { restored: [], removed: [], refused: [] };
    },
  };
});

vi.mock("../../../src/runners/run-one.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/run-one.ts")>();
  return {
    ...real,
    runOne: async (input: RunOneInput) => {
      spawned.push(input);
      throw new Error("captured");
    },
  };
});

const { runAttempt } = await import("../../../src/runners/run-attempt.ts");
const { spawnRunner } = await import("../../../src/runners/run-context.ts");

function fixture(runner: "vitest" | "jest") {
  let n = 0;
  const run = {
    // The same random values in each attempt, so only the timeout differs.
    hex: () => `${(n++ % 4).toString(16).padStart(16, "0")}`,
    space: { out: "/space/out", cache: "/space/cache" },
    sequencer: "/space/seq.cjs",
    marker: { name: "_MARKER0001" },
    env: { load: "_LOAD00001" },
    node: "/usr/bin/node",
    nodeArgs: ["--no-warnings"],
    childEnv: (_s: unknown, extra: Record<string, string>) => ({ PATH: "/bin", ...extra }),
    input: { settings: { noBail: false } },
    deps: {
      fault: null,
      // An installed vitest without a module cache: no reporter of ours to stage.
      fs: { readdir: () => ["cli.js"], readFile: () => Buffer.from("") },
      spawn: () => undefined,
    },
    deadline: { signal: new AbortController().signal },
    control: { track: () => undefined },
    supervisor: null,
    // The count of test processes started (f619b93e, WF-W212).
    spawned: { count: 0 },
    obsoleteSnapshots: new Set(),
  };
  const job = {
    pkg: "",
    cmd: null,
    resolved: { runner, entry: `/deps/${runner}/bin.js`, version: "1.0.0" },
  };
  const sandbox = { index: 0, dir: "/sb/0/repo", root: "/sb/0", writer: null };
  const planned = {
    mutant: { id: "m1", file: "src/a.ts" },
    selection: { tests: ["test/a.test.ts", "test/b.test.ts"], coveringTests: [] },
    timeoutMs: 1_000,
  };
  return { run, job, sandbox, planned, reset: () => (n = 0) };
}

describe("a spawn's timeout is invisible to the test it runs", () => {
  it.each(["vitest", "jest"] as const)(
    "%s: argv, env and cwd do not depend on it",
    async (runner) => {
      const f = fixture(runner);
      spawned.length = 0;
      resets.length = 0;
      for (const timeoutMs of [1_000, 987_654]) {
        f.reset();
        await expect(
          runAttempt(
            f.run as never,
            f.job as never,
            f.sandbox as never,
            [],
            f.planned as never,
            timeoutMs,
            new Set(),
          ),
        ).rejects.toThrow("captured");
      }
      const [short, long] = spawned;
      expect(short?.timeoutMs).toBe(1_000);
      expect(long?.timeoutMs).toBe(987_654);
      const seen = ({ timeoutMs: _t, signal: _s, ...rest }: RunOneInput) => rest;
      expect(seen(long as RunOneInput)).toEqual(seen(short as RunOneInput));
      // And no form of either number is anywhere a test can read.
      const text = JSON.stringify(seen(long as RunOneInput));
      for (const shown of ["987654", "987.654", "988"]) {
        expect(text).not.toContain(shown);
      }
      // A mutant or canary run never keeps TMPDIR: only baseline run 2 does (N-B6-1, PE-23).
      expect(resets).toEqual([{}, {}]);
    },
  );
});

describe("baseline run 2's kept TMPDIR is invisible in what the child is given", () => {
  it.each(["vitest", "jest"] as const)(
    "%s: argv, env and cwd are the same with and without keepTemp",
    async (runner) => {
      const f = fixture(runner);
      spawned.length = 0;
      for (const options of [{}, { keepTemp: true }]) {
        f.reset();
        await expect(
          spawnRunner(
            f.run as never,
            f.sandbox as never,
            f.job as never,
            ["x"],
            {},
            1_000,
            options,
          ),
        ).rejects.toThrow("captured");
      }
      const [plain, kept] = spawned;
      const seen = ({ signal: _s, ...rest }: RunOneInput) => rest;
      expect(seen(kept as RunOneInput)).toEqual(seen(plain as RunOneInput));
    },
  );
});

/**
 * Proof for test/harness/run-shape.ts (QA grid group 6, 76be27f): the text canary draws one
 * mutant's selection, and selections list one or two test files, so the old comparison (one
 * placeholder per file) fails exactly when the drawn selection has a different number of files
 * than the mutant it is compared with. The new one passes both, and still fails a queue run that
 * differs in a flag, an environment name or the cwd. And a canary's file list is always one some
 * planned mutant of the same run uses.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { Run } from "../../../src/runners/run-context.ts";
import { loggedArgv, queueShape, type RunLine, rawShape } from "../../harness/run-shape.ts";

vi.mock("../../../src/runners/js-package.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/js-package.ts")>();
  return {
    ...real,
    textCanaryBytes: () => Buffer.from("text"),
    statementCanaryBytes: () => Buffer.from("statement"),
  };
});

const { planCanaries } = await import("../../../src/runners/run-canaries.ts");
const { mutantArgv } = await import("../../../src/runners/js-argv.ts");
const { assignPartners } = await import("../../../src/runners/canary-placement.ts");

/** m0 is reached by test/a only, m1 by test/a and test/b. */
const PLANNED = [
  { file: "src/a.js", tests: ["test/a.test.js"] },
  { file: "src/a.js", tests: ["test/a.test.js", "test/b.test.js"] },
].map(({ file, tests }, i) => ({
  mutant: { id: `m${i}`, file, anchor: { line: i + 1 } },
  selection: { tests, coveringTests: [] },
  timeoutMs: 1_000,
})) as unknown as Planned[];

const plan = {
  files: new Map([["src/a.js", { path: "src/a.js", headerAt: 0 }]]),
  siteOf: new Map(),
  sites: new Map(),
};

/** A run whose CSPRNG returns `values` in order (each as 4 bytes), then random bytes. */
function runWith(values: number[]): Run {
  const queue = [...values];
  return {
    random: (n: number) => {
      const v = queue.shift();
      if (v === undefined) {
        return randomBytes(n);
      }
      const b = Buffer.alloc(n);
      b.writeUInt32BE(v, 0);
      return b;
    },
    env: { load: "../.0123456789abcdef" },
    deps: { logger: { event: () => undefined } },
  } as unknown as Run;
}

const JEST = {
  runner: "jest" as const,
  entry: "/deps/jest/bin/jest.js",
  version: "29.7.0",
  moduleCache: null,
  outputFile: "/out/h.json",
  cacheDir: "/cache/0",
  sequencer: "/out/h.cjs",
};

/** The line a jest test logs for a run of `tests` (same env and cwd for every run). */
function line(tests: readonly string[]): RunLine {
  return {
    names: ["CI", "HOME", "PATH", "_R", "_R"],
    values: ["../.h", "h"],
    ci: [],
    argv: loggedArgv(mutantArgv(JEST, tests, true).slice(1)),
    cwd: "/tmp/sandbox/sn/repo",
  };
}

/** The text canary whose partner is PLANNED[pick] (PE-43: a canary runs its partner's list). */
function textCanaryTests(pick: number): readonly string[] {
  const partner = PLANNED[pick] as Planned;
  const canaries = planCanaries(runWith([7]), {} as never, plan as never, PLANNED, [partner]);
  const text = canaries.find((c) => c.kind === "text");
  return text?.planned.selection.tests ?? [];
}

describe("group 6 shape comparison (76be27f)", () => {
  it("the partner decides the text canary's selection: one file or two", () => {
    expect(textCanaryTests(0)).toEqual(["test/a.test.js"]);
    expect(textCanaryTests(1)).toEqual(["test/a.test.js", "test/b.test.js"]);
  });

  it("old comparison: fails only when the counts differ; new comparison: passes both", () => {
    const mutant = line(PLANNED[0]?.selection.tests ?? []);
    const oneFile = line(textCanaryTests(0));
    const twoFiles = line(textCanaryTests(1));
    expect(rawShape(oneFile)).toBe(rawShape(mutant));
    expect(rawShape(twoFiles)).not.toBe(rawShape(mutant));
    expect(queueShape(oneFile)).toBe(queueShape(mutant));
    expect(queueShape(twoFiles)).toBe(queueShape(mutant));
  });

  it("still fails a run with another flag, another env name, another value shape or cwd", () => {
    const base = line(["test/a.test.js"]);
    const variants: RunLine[] = [
      { ...base, argv: [...base.argv, "--maxWorkers=4"] },
      { ...base, argv: base.argv.filter((a) => a !== "--runInBand") },
      { ...base, names: [...base.names, "WOULDFAIL_CANARY"] },
      { ...base, values: ["../.h", "n"] },
      { ...base, cwd: "/tmp/sandbox/sn/other" },
      { ...base, ci: ["GITHUB_TOKEN"] },
    ];
    for (const v of variants) {
      expect(queueShape(v), JSON.stringify(v)).not.toBe(queueShape(base));
    }
  });
});

describe("a canary's file list is always some planned mutant's", () => {
  it("every canary planCanaries returns, over many draws", () => {
    const selections = new Set(PLANNED.map((p) => p.selection.tests.join(" ")));
    for (let trial = 0; trial < 200; trial++) {
      const run = runWith([]);
      const canaries = planCanaries(
        run,
        {} as never,
        plan as never,
        PLANNED,
        assignPartners(run, PLANNED, 5),
      );
      expect(canaries.length).toBeGreaterThan(0);
      for (const c of canaries) {
        expect([...selections], `${c.kind}: ${c.planned.selection.tests.join(" ")}`).toContain(
          c.planned.selection.tests.join(" "),
        );
      }
    }
  });
});

/**
 * Ruling P4-D15: when not-run mutants or unconfirmed kills could change the decision a context
 * makes, the run is WF-E307. In the hook that decision is the block under `hook.blockOn`, not an
 * exit code (the hook always exits 0, so comparing exit codes would never see a difference). The
 * hook engine hands its block decision to the check, which passes it to the report.
 */
import { describe, expect, it, vi } from "vitest";
import type { CheckOptions } from "../../../src/core/check.ts";
import type { Verdict } from "../../../src/core/report-types.ts";
import { blocks } from "../../../src/hook/engine.ts";
import { hookBlocks } from "../../../src/score/exit.ts";

const seen: CheckOptions[] = [];

vi.mock("../../../src/core/check.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/core/check.ts")>();
  return {
    ...real,
    checkScopeStop: () => null,
    runCheck: async (_analysis: unknown, options: CheckOptions) => {
      seen.push(options);
      return { kind: "interrupted" };
    },
  };
});
vi.mock("../../../src/core/pipeline.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/core/pipeline.ts")>();
  return { ...real, analyzeScope: () => ({}) };
});

const { runEngine } = await import("../../../src/hook/engine.ts");

const VERDICTS: readonly Verdict[] = ["pass", "warn", "fail"];

describe("P4-D15: the hook's own block decision", () => {
  it.each([
    ["warn", [false, true, true]],
    ["fail", [false, false, true]],
  ] as const)("blockOn %s blocks %j for pass, warn, fail", (blockOn, expected) => {
    expect(VERDICTS.map((v) => hookBlocks(v, blockOn) === "block")).toEqual(expected);
    // The hook's own test is that same function, through the engine.
    expect(VERDICTS.map((v) => blocks(v, blockOn))).toEqual(expected);
  });

  it.each(["warn", "fail"] as const)(
    "the engine passes the block under blockOn %s to the check",
    async (blockOn) => {
      seen.length = 0;
      await runEngine({
        root: "/nowhere",
        env: {},
        logger: { event: () => undefined } as never,
        monotonic: () => 0,
        started: 0,
        startedAt: new Date(0).toISOString(),
        warn: () => undefined,
        blockOn,
      });
      const decision = seen[0]?.decision;
      expect(decision).toBeDefined();
      expect(VERDICTS.map((v) => decision?.(v))).toEqual(
        VERDICTS.map((v) => hookBlocks(v, blockOn)),
      );
      // With blockOn warn, a WARN is a different decision from a PASS; the CLI under
      // `failOn: fail` treats them alike.
      expect(decision?.("warn") !== decision?.("pass")).toBe(blockOn === "warn");
    },
  );
});

/**
 * A Python escalation wave whose lines cannot take a canary (coordinator ruling, option 2). A
 * Python canary sits on one of the wave's own lines, which is also its partner (PE-43), so the
 * main pool can have sites while the wave has none: a fact about the change. The whole wave is
 * dropped before any of its breaks runs, also when a break would have needed a serial
 * confirmation (no fresh serial canaries as the only guard); its breaks become P4-D15 unknowns,
 * the drop named for what it is. With a site placed, the count is delivered by reuse, so a short
 * count there is a wouldfail bug (internal WF-E307), and a full count lets the wave run.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MutantRecord } from "../../../src/core/mutant-types.ts";
import type { MutantExecution } from "../../../src/core/run-types.ts";
import type { PyCanary, PyContext } from "../../../src/runners/pytest-attempt.ts";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { JobStats, Run } from "../../../src/runners/run-context.ts";

const mocks = vi.hoisted(() => ({
  sites: 0,
  /** What a break would return if one ran: a suspicious kill needs a serial confirmation. */
  suspicious: false,
  breaks: 0,
}));

vi.mock("../../../src/runners/pytest-attempt.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/pytest-attempt.ts")>();
  return {
    ...real,
    chooseCanaries: (_run: Run, _ctx: PyContext, fit: readonly Planned[], count: number) =>
      Array.from({ length: Math.min(mocks.sites, count) }, (_, i) => ({
        kind: i % 2 === 0 ? "statement" : "text",
        planned: fit[i % fit.length],
        bytes: Buffer.from(`canary ${i}`),
      })) as unknown as PyCanary[],
    pytestAttempt: async () => {
      mocks.breaks += 1;
      return {
        status: "killed",
        statusReason: "test-failed",
        killedBy: "t",
        failureMessage: null,
        failingTests: ["t"],
        ...(mocks.suspicious ? { suspicious: true } : {}),
      };
    },
  };
});

const { escalatePy } = await import("../../../src/runners/pytest-pool.ts");

const record = (id: string, line: number) => ({ id, file: "pkg/a.py", line }) as MutantRecord;
const caught = { status: "killed", statusReason: "test-failed" } as MutantExecution;

/** `lines` fully caught lines in the main pool, so the wave has one candidate on each. */
function setup(lines = 2) {
  const live = new AbortController();
  const run = {
    deadline: { signal: live.signal, expired: () => false },
    control: { signal: live.signal },
    input: { deadline: 10 ** 12, settings: { noBail: false } },
    space: { sandboxes: [{ dir: "/s0" }, { dir: "/s1" }] },
    deps: { monotonic: () => 0, logger: { event: () => undefined, advisory: () => undefined } },
    random: (n: number) => Buffer.alloc(n, 7),
    hex: () => "0123456789abcdef",
    warnings: [] as string[],
  } as unknown as Run;
  const at = Array.from({ length: lines }, (_, i) => 2 + 3 * i);
  const ctx = {
    job: {
      mutants: at.map((line, i) => record(`m${i + 1}`, line)),
      reserve: at.map((line, i) => record(`e${i + 1}`, line)),
    },
  } as unknown as PyContext;
  const out = new Map<string, MutantExecution>(at.map((_, i) => [`m${i + 1}`, caught]));
  const stats = {
    canaries: { count: 6, passed: 6 },
    escalationsLeft: 50,
    incomplete: false,
  } as unknown as JobStats;
  const planFor = (records: readonly MutantRecord[]): Planned[] =>
    records.map((mutant) => ({
      mutant,
      selection: { tests: ["t"], coveringTests: [] },
      timeoutMs: 5,
    }));
  return { run, ctx, out, stats, planFor };
}

beforeEach(() => {
  mocks.sites = 0;
  mocks.suspicious = false;
  mocks.breaks = 0;
});

describe("a Python escalation wave with no line that can take a canary", () => {
  it("is dropped before any of its breaks runs, its breaks named as such", async () => {
    // The main pool had its sites (its 6 canaries passed); none of the wave's lines takes one.
    const { run, ctx, out, stats, planFor } = setup();
    await escalatePy(run, ctx, out, stats, planFor);
    expect(mocks.breaks, "no break of the wave ran").toBe(0);
    for (const id of ["e1", "e2"]) {
      expect(out.get(id)).toMatchObject({
        status: "not-run",
        statusReason: "no-canary-site",
        escalated: true,
      });
    }
    expect(stats.dropped).toEqual([{ breaks: 2, lines: 2, why: "no-site" }]);
    // The main pool's results and canaries are untouched.
    expect(out.get("m1")).toBe(caught);
    expect(stats.canaries).toEqual({ count: 6, passed: 6 });
  });

  it("is dropped whole when its breaks would need serial confirmations", async () => {
    // Were the wave run, its kills would be suspicious and confirmed in the serial phase, whose
    // fresh canaries would then be the only guard. It never gets there.
    mocks.suspicious = true;
    const { run, ctx, out, stats, planFor } = setup();
    await escalatePy(run, ctx, out, stats, planFor);
    expect(mocks.breaks).toBe(0);
    expect(stats.dropped).toEqual([{ breaks: 2, lines: 2, why: "no-site" }]);
    expect([...out.values()].filter((e) => e.escalated === true && e.status !== "not-run")).toEqual(
      [],
    );
  });
});

describe("a Python escalation wave with a site placed", () => {
  it("a short count is a wouldfail bug: internal WF-E307 before any break runs", async () => {
    // One site placed but fewer than the count: deliverCount reuses sites, so this cannot
    // happen today; if it did, it is not a fact about the change.
    // Ten wave lines want waveCanaryCount(10) = 2 canaries; one site is placed.
    mocks.sites = 1;
    const { run, ctx, out, stats, planFor } = setup(10);
    await expect(escalatePy(run, ctx, out, stats, planFor)).rejects.toMatchObject({
      failure: { code: "WF-E307", errorClass: "internal" },
    });
    expect(mocks.breaks).toBe(0);
  });

  it("the full count passes the check and the wave's breaks start", async () => {
    // Enough sites: the check lets the wave run (the pool itself is covered by the integration
    // tests; here it is enough that a break starts).
    mocks.sites = 99;
    const { run, ctx, out, stats, planFor } = setup();
    await escalatePy(run, ctx, out, stats, planFor).catch(() => undefined);
    expect(mocks.breaks).toBeGreaterThan(0);
    expect(stats.dropped?.some((d) => d.why === "no-site") ?? false).toBe(false);
  });
});

/**
 * The mutant queue without a runner (Phase 3 watchdog follow-ups to the beaa4f2 review, rulings
 * P4-D11, P4-D14, P4-D17, P4-D18 and PE-43). These pin the order and the verdicts:
 * - each pool runs exactly in `shufflePool()`'s order; with no suspicious run only the end wave
 *   runs after the pools, after every mutant has finished (P4-D17);
 * - every canary runs the test list of a mutant of its own pool that really runs (PE-43), owed
 *   partners are never refused, and an owed partner the deadline stops is WF-E307;
 * - the first pool is what the forecast fits; the rest run once more as a further pool with its
 *   own canaries, never fewer pool canaries than one pool of all of them would have had;
 * - the serial phase mixes canary re-runs among confirmations, its fresh canaries run started
 *   mutants' lists, and its end canary runs last;
 * - a re-run the deadline stops is WF-E307, a sure canary failure WF-E312, plain timeouts WF-E307.
 */
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TERM_GRACE_MS } from "../../../src/exec/supervisor.ts";
import type { Placed } from "../../../src/runners/canary-placement.ts";
import type { Planned } from "../../../src/runners/run-attempt.ts";
import type { Canary } from "../../../src/runners/run-canaries.ts";
import type { JobRun } from "../../../src/runners/run-mutants.ts";

/** A mocked canary: `planned` is its partner (as in the product), `cid` its own id. */
type MockCanary = Canary & { readonly cid: string };

/** Every run, in start order: `m:<id>` or `c:<cid>`. */
const order: string[] = [];
/** Each pool's order as shufflePool returned it. */
const pools: Placed<Planned, MockCanary>[][] = [];
/** Pool canary ids (in a shufflePool output). */
const poolCanaries = new Set<string>();
/** How a canary run ends, by kind: "pass", "suspicious", "fail", "timeout", "unrun". */
const behaviour = { pool: "pass", end: "pass", rerun: "pass", fresh: "pass" };
/** Pools, counted from 1, whose canaries fail ("hostile once the first pool drains"). */
const failPools = new Set<number>();
let canaryIds = 0;
/** When set, planCanaries places only this many canaries (a pool short of sites, PE-45). */
let placeAtMost: number | null = null;
/** Start and end of every run, in time order. */
const events: string[] = [];
/** Extra milliseconds a run of this mutant or canary id takes. */
const delays = new Map<string, number>();
/** Mutants whose first run the deadline stops (not-run). */
const unrunMutants = new Set<string>();
const pause = (id: string) => new Promise((done) => setTimeout(done, delays.get(id) ?? 0));
/**
 * The deadline that fires once every mutant and every pool canary of the first pool has run, so
 * no pool task is left and only the end wave remains ("during": the last task, a mutant, is cut
 * off by it and ends not-run). Separate from the user's stop (`control`), as in the product.
 */
let deadlineAt: { ctl: AbortController; when: "during" | "after" } | null = null;
/** In "during": the break held back to end last. */
let slowId: string | null = null;
/** A pool canary's partner: its break is owed, so cutting it off would be WF-E307 by itself. */
const isPartner = (id: string) =>
  (pools[0] ?? []).some((slot) => slot.kind === "canary" && slot.canary.planned.mutant.id === id);
/** True when the deadline fires now: the last pool task just ended. */
function poolDrained(): boolean {
  if (deadlineAt === null || deadlineAt.ctl.signal.aborted || pools.length === 0) {
    return false;
  }
  const first = pools[0] ?? [];
  const done = first.every((slot) => events.includes(`end ${label(slot)}`));
  if (done) {
    deadlineAt.ctl.abort();
  }
  return done;
}

vi.mock("../../../src/runners/run-attempt.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/run-attempt.ts")>();
  return {
    ...real,
    runMutantOnce: vi.fn(async (...args: unknown[]) => {
      const p = args[5] as Planned;
      order.push(`m:${p.mutant.id}`);
      events.push(`start m:${p.mutant.id}`);
      if (deadlineAt?.when === "during" && slowId === null && !isPartner(p.mutant.id)) {
        // The first mutant that is no canary's partner waits until every other pool task has
        // ended (two workers), so the deadline cuts off a break nobody owes: only the missing end
        // wave can make the run WF-E307.
        slowId = p.mutant.id;
        const others = (pools[0] ?? []).filter((slot) => label(slot) !== `m:${p.mutant.id}`);
        while (!others.every((slot) => events.includes(`end ${label(slot)}`))) {
          await new Promise((done) => setTimeout(done, 2));
        }
      }
      await pause(p.mutant.id);
      events.push(`end m:${p.mutant.id}`);
      const cut = poolDrained() && deadlineAt?.when === "during";
      const unrun = unrunMutants.has(p.mutant.id) || cut;
      return {
        classified: unrun
          ? { status: "not-run", statusReason: "deadline", killedBy: null, failureMessage: null }
          : { status: "killed", statusReason: "test-failed", killedBy: null, failureMessage: null },
        observation: { durationMs: 5, output: "" },
      };
    }),
  };
});

vi.mock("../../../src/runners/run-canaries.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/run-canaries.ts")>();
  return {
    ...real,
    // No text edits here (statement canaries only), so no pool has a text carrier (PE-55).
    poolCarriers: (): Planned[] => [],
    planCanaries: (
      _run: unknown,
      _job: unknown,
      _plan: unknown,
      _planned: Planned[],
      partners: Planned[],
    ): MockCanary[] =>
      partners.slice(0, placeAtMost ?? partners.length).map((partner) => ({
        kind: "statement",
        planned: partner,
        writes: [],
        cid: `c${canaryIds++}`,
      })),
    runCanary: vi.fn(async (...args: unknown[]) => {
      const canary = args[3] as MockCanary;
      const id = canary.cid;
      const serial = args[5] !== undefined;
      const seen = order.includes(`c:${id}`);
      order.push(`c:${id}`);
      events.push(`start c:${id}`);
      await pause(id);
      events.push(`end c:${id}`);
      poolDrained();
      const poolNo =
        pools.findIndex((p) => p.some((s) => s.kind === "canary" && s.canary.cid === id)) + 1;
      const how = poolCanaries.has(id)
        ? seen
          ? behaviour.rerun
          : failPools.has(poolNo)
            ? "fail"
            : behaviour.pool
        : serial
          ? seen
            ? behaviour.rerun
            : behaviour.fresh
          : behaviour.end;
      return {
        kind: canary.kind,
        passed: how === "pass",
        // A plain timeout is suspicious (it gets its 2T re-run) and ends `timeout`, no reason.
        suspicious: how === "suspicious" || how === "timeout",
        classified: {
          status: how === "unrun" ? "not-run" : how === "timeout" ? "timeout" : "survived",
          statusReason: null,
        },
      };
    }),
  };
});

vi.mock("../../../src/runners/canary-placement.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/canary-placement.ts")>();
  return {
    ...real,
    shufflePool: (...args: Parameters<typeof real.shufflePool>) => {
      const out = real.shufflePool(...args) as Placed<Planned, MockCanary>[];
      pools.push(out);
      for (const s of out) {
        if (s.kind === "canary") {
          poolCanaries.add(s.canary.cid);
        }
      }
      return out;
    },
  };
});

vi.mock("../../../src/runners/js-package.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/runners/js-package.ts")>();
  return { ...real, mutatedBytes: () => Buffer.alloc(0) };
});

const { escalate, runMutants } = await import("../../../src/runners/run-mutants.ts");
const { canaryCount, poolCanaryCount, waveCanaryCount } = await import(
  "../../../src/runners/canary-placement.ts"
);

/** n mutants, each with its own test file, so every list belongs to one mutant. */
function planned(n: number, timeoutMs: number): Planned[] {
  return Array.from({ length: n }, (_, i) => ({
    mutant: { id: `m${i}`, file: "src/a.ts" },
    selection: { tests: [`test/m${i}.test.ts`], coveringTests: [] },
    timeoutMs,
  })) as unknown as Planned[];
}

function job(
  deadline: number,
  options: {
    suspicious?: boolean;
    workers?: number;
    forecast?: (p: Planned) => number;
    deadline?: AbortController;
  } = {},
): JobRun {
  const live = new AbortController();
  const deadlineSignal = (options.deadline ?? live).signal;
  return {
    run: {
      random: (n: number) => randomBytes(n),
      redact: (t: string) => t,
      env: { load: "_LOAD00001" },
      deps: {
        monotonic: () => 0,
        logger: { event: () => undefined },
        classifier: {
          needsConfirmation: () => options.suspicious === true,
          confirmKill: (_first: unknown, again: unknown) => again,
        },
      },
      space: {
        sandboxes: Array.from({ length: options.workers ?? 1 }, (_, index) => ({ index })),
      },
      deadline: { signal: deadlineSignal },
      control: { signal: live.signal },
      input: { deadline, settings: { noBail: false } },
    },
    job: {},
    plan: { files: new Map([["src/a.ts", {}]]), siteOf: new Map(), sites: new Map() },
    baselinePassed: new Set(),
    out: new Map(),
    stats: { incomplete: false, canaries: { count: 0, passed: 0 }, textCanaries: { kept: 0 } },
    ...(options.forecast === undefined ? {} : { forecast: options.forecast }),
  } as unknown as JobRun;
}

const label = (s: Placed<Planned, MockCanary>) =>
  s.kind === "item" ? `m:${s.item.mutant.id}` : `c:${s.canary.cid}`;
const isCanary = (o: string) => o.startsWith("c:");
const mutantRuns = () => order.filter((o) => o.startsWith("m:"));

beforeEach(() => {
  order.length = 0;
  pools.length = 0;
  poolCanaries.clear();
  failPools.clear();
  canaryIds = 0;
  placeAtMost = null;
  events.length = 0;
  delays.clear();
  unrunMutants.clear();
  deadlineAt = null;
  slowId = null;
  Object.assign(behaviour, { pool: "pass", end: "pass", rerun: "pass", fresh: "pass" });
});

describe("each pool follows shufflePool() exactly", () => {
  it.each([1, 7, 23, 60])(
    "%i mutants on one worker: one pool in that order, then the end canary, nothing else",
    async (n) => {
      await runMutants(job(1e12), planned(n, 1_000), 2);
      expect(pools).toHaveLength(1);
      const pool = (pools[0] ?? []).map(label);
      // No suspicious run: no serial phase; one end canary (one worker) after the pool.
      expect(order.slice(0, pool.length)).toEqual(pool);
      expect(order.slice(pool.length)).toHaveLength(1);
      expect(isCanary(order.at(-1) ?? "")).toBe(true);
      expect(poolCanaries.has((order.at(-1) ?? "").slice(2))).toBe(false);
      expect(mutantRuns()).toHaveLength(n);
    },
  );

  it("nothing fits with its canaries: every mutant not-run/budget, none runs, WF-E307", async () => {
    const j = job(10_000);
    const p = planned(9, 60_000);
    await expect(runMutants(j, p, 2)).rejects.toMatchObject({ failure: { code: "WF-E307" } });
    expect(order).toEqual([]);
    for (const m of p) {
      expect(j.out.get(m.mutant.id)).toMatchObject({ status: "not-run", statusReason: "budget" });
    }
  });
});

describe("PE-43: every canary runs a list some mutant of its pool really runs", () => {
  it("over many draws, with the forecast fitting all, half, 2 or 1 of the mutants", async () => {
    const n = 12;
    for (const fit of [n, 6, 2, 1]) {
      for (let trial = 0; trial < 40; trial++) {
        order.length = 0;
        pools.length = 0;
        poolCanaries.clear();
        // Each mutant forecasts 1 s; the budget holds `fit` mutants with their pool canaries,
        // the end wave and the kill grace, and never one more.
        const deadline = (fit + poolCanaryCount(fit)) * 1_000 + 1_000 + TERM_GRACE_MS + 500;
        const j = job(deadline, { forecast: () => 1_000 });
        await runMutants(j, planned(n, 60_000), 2).catch(() => undefined);
        const ran = new Set(mutantRuns().map((o) => o.slice(2)));
        for (const [i, pool] of pools.entries()) {
          const items = new Set(pool.flatMap((s) => (s.kind === "item" ? [s.item.mutant.id] : [])));
          for (const s of pool) {
            if (s.kind === "canary") {
              // Its partner is a mutant of this same pool, and that mutant ran.
              expect(items.has(s.canary.planned.mutant.id), `pool ${i + 1}`).toBe(true);
              expect(ran.has(s.canary.planned.mutant.id)).toBe(true);
            }
          }
        }
        // Mutants beyond the first pool never join it.
        expect(pools[0]?.filter((s) => s.kind === "item").length).toBeLessThanOrEqual(fit);
      }
    }
  });

  it("an owed partner is never refused, even when the reserve refuses other mutants", async () => {
    for (let trial = 0; trial < 30; trial++) {
      order.length = 0;
      pools.length = 0;
      poolCanaries.clear();
      const p = planned(8, 60_000);
      const deadline = (8 + poolCanaryCount(8)) * 1_000 + 1_000 + TERM_GRACE_MS + 500;
      // The forecast says all fit; the runs then cost more, so the reserve refuses some.
      let spent = 0;
      const j = job(deadline, { forecast: () => 1_000 });
      (j.run.deps as { monotonic: () => number }).monotonic = () => spent;
      vi.mocked(
        (await import("../../../src/runners/run-attempt.ts")).runMutantOnce,
      ).mockImplementation(async (...args: unknown[]) => {
        const m = args[5] as Planned;
        order.push(`m:${m.mutant.id}`);
        spent += 3_000;
        return {
          classified: {
            status: "killed",
            statusReason: "test-failed",
            killedBy: null,
            failureMessage: null,
          },
          observation: { durationMs: 5, output: "" },
        } as never;
      });
      await runMutants(j, p, 2).catch(() => undefined);
      const owed = new Set(
        (pools[0] ?? []).flatMap((s) => (s.kind === "canary" ? [s.canary.planned.mutant.id] : [])),
      );
      for (const id of owed) {
        expect(j.out.get(id)?.statusReason, id).not.toBe("budget");
      }
      vi.mocked(
        (await import("../../../src/runners/run-attempt.ts")).runMutantOnce,
      ).mockRestore?.();
    }
  });

  it("an owed partner the deadline stops is WF-E307, never a score", async () => {
    const p = planned(6, 1_000);
    for (const m of p) {
      unrunMutants.add(m.mutant.id);
    }
    await expect(runMutants(job(1e12), p, 2)).rejects.toMatchObject({
      failure: { code: "WF-E307" },
    });
  });
});

describe("a dropped escalation wave (coordinator ruling 2026-12-24)", () => {
  it("a wave canary that ran and failed is WF-E312, even when the wave is dropped as well", async () => {
    behaviour.pool = "fail";
    behaviour.end = "unrun";
    await expect(runMutants(job(1e12), planned(4, 1_000), 1)).rejects.toMatchObject({
      failure: { code: "WF-E312" },
    });
  });

  it("counts only the canaries that ran: never-run ones stay out of count", async () => {
    behaviour.end = "unrun";
    const j = job(1e12);
    await expect(runMutants(j, planned(4, 1_000), 1)).resolves.toBe(false);
    const ran = order.filter(isCanary).length - 1;
    expect(ran).toBe(waveCanaryCount(4));
    expect(j.stats.canaries).toEqual({ count: ran, passed: ran });
  });

  it("drops every result of the wave, killed ones too, to not-run/deadline", async () => {
    behaviour.end = "unrun";
    const j = job(1e12);
    const selected = planned(2, 1_000).map((p) => p.mutant);
    const reserve = planned(4, 1_000).map((p) => ({ ...p.mutant, id: `r${p.mutant.id}` }));
    for (const m of selected) {
      j.out.set(m.id, { status: "killed" } as never);
    }
    Object.assign(j.job, { mutants: selected, reserve });
    Object.assign(j.stats, { escalationsLeft: 5 });
    await escalate(
      j,
      (records) =>
        records.map((mutant) => ({
          mutant,
          selection: { tests: [`test/${mutant.id}.test.ts`], coveringTests: [] },
          timeoutMs: 1_000,
        })) as unknown as Planned[],
    );
    // The wave ran its mutant (the mock kills every mutant), then lost its end canary.
    expect(mutantRuns()).toEqual(["m:rm0"]);
    expect(j.out.get("rm0")).toMatchObject({
      status: "not-run",
      statusReason: "deadline",
      escalated: true,
    });
    // The drop is recorded, with why (for the WF-W210 wording).
    expect(j.stats.dropped).toEqual([{ breaks: 1, lines: 1, why: "time" }]);
  });

  it("every extra break that did not run is recorded: one cut off by time, or its whole wave", async () => {
    let partial = 0;
    for (let trial = 0; trial < 30; trial++) {
      order.length = 0;
      pools.length = 0;
      poolCanaries.clear();
      unrunMutants.clear();
      const j = job(1e12);
      const selected = planned(4, 1_000).map((p, i) => ({ ...p.mutant, line: i + 1 }));
      const reserve = selected.map((m) => ({ ...m, id: `r${m.id}` }));
      for (const m of selected) {
        j.out.set(m.id, { status: "killed" } as never);
      }
      Object.assign(j.job, { mutants: selected, reserve });
      Object.assign(j.stats, { escalationsLeft: 5 });
      // The deadline stops one extra break; whether its wave survives depends on whether that
      // break was a canary's partner (owed, PE-43: then the whole wave is dropped).
      unrunMutants.add("rm0");
      await escalate(
        j,
        (records) =>
          records.map((mutant) => ({
            mutant,
            selection: { tests: [`test/${mutant.id}.test.ts`], coveringTests: [] },
            timeoutMs: 1_000,
          })) as unknown as Planned[],
      );
      const notRun = reserve.filter((r) => j.out.get(r.id)?.status === "not-run").length;
      const ran = reserve.filter((r) => j.out.get(r.id)?.status === "killed").length;
      partial += ran > 0 ? 1 : 0;
      // One entry per wave, and its total is every extra break that did not run.
      expect(j.stats.dropped).toHaveLength(1);
      expect(j.stats.dropped?.[0]?.breaks).toBe(notRun);
      expect(notRun).toBeGreaterThanOrEqual(1);
    }
    // Both cases occurred: a lone break cut off in a wave that stood, and a whole wave dropped.
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(30);
  });

  it("a wave dropped because a canary only timed out: recorded as such, and count leaves it out", async () => {
    behaviour.end = "timeout";
    behaviour.rerun = "timeout";
    const j = job(1e12);
    await expect(runMutants(j, planned(4, 1_000), 1)).resolves.toBe(false);
    expect(j.stats.dropWhy).toBe("canary");
    // The end canary timed out at T and at 2T: it ran but gave no answer, so it is not counted.
    // Counted: the pool canary and the serial phase's fresh canaries for its one re-run
    // (canaryCount(1) plus its end canary), all of which passed.
    const answered = waveCanaryCount(4) + canaryCount(1) + 1;
    expect(j.stats.canaries).toEqual({ count: answered, passed: answered });
  });

  it("a suite that stalls on check breaks cannot hide behind dropped waves: the main queue is WF-E307", async () => {
    // The same stall in a job's own queue: never dropped, never a score (P4-D18). A suite that
    // stalls only in the wave gains nothing: the wave's results are all dropped (no kill can be
    // faked there), and its breaks are P4-D15 unknowns.
    behaviour.end = "timeout";
    behaviour.rerun = "timeout";
    await expect(runMutants(job(1e12), planned(4, 1_000), 2)).rejects.toMatchObject({
      failure: { code: "WF-E307" },
    });
  });
});

describe("PE-45: a job's pool runs only with every canary it asked for", () => {
  it("wants 6, places 3: WF-E307 before any mutant runs", async () => {
    placeAtMost = 3;
    await expect(runMutants(job(1e12), planned(6, 1_000), 2)).rejects.toMatchObject({
      failure: { code: "WF-E307", message: expect.stringContaining("only 3 of the 6 canaries") },
    });
    expect(mutantRuns()).toHaveLength(0);
  });

  it("an escalation wave short of its count is refused too: no break of it runs", async () => {
    // waveCanaryCount(30) is 4; with 3 placed, its kills would join the score at weaker odds.
    expect(waveCanaryCount(30)).toBe(4);
    placeAtMost = 3;
    await expect(runMutants(job(1e12), planned(30, 1_000), 1)).rejects.toMatchObject({
      failure: { code: "WF-E307", message: expect.stringContaining("only 3 of the 4 canaries") },
    });
    expect(mutantRuns()).toHaveLength(0);
    placeAtMost = 4;
    order.length = 0;
    await runMutants(job(1e12), planned(30, 1_000), 1);
    expect(mutantRuns()).toHaveLength(30);
  });
});

describe("PE-43 further pool: what the first forecast could not hold", () => {
  it("a forecast of 3 that proves fast: the rest run as a further pool with its own canaries", async () => {
    const n = 12;
    let fast = false;
    // The first forecast is slow (10 s a run); once a mutant has run it is fast (1 s).
    const forecast = () => (fast ? 1_000 : 10_000);
    const deadline = (3 + poolCanaryCount(3)) * 10_000 + 10_000 + TERM_GRACE_MS + 500;
    const j = job(deadline, { forecast });
    vi.mocked((await import("../../../src/runners/run-attempt.ts")).runMutantOnce);
    const before = mutantRuns().length;
    const onRun = (o: string) => {
      if (o.startsWith("m:")) {
        fast = true;
      }
    };
    const push = order.push.bind(order);
    order.push = (...items: string[]) => {
      items.forEach(onRun);
      return push(...items);
    };
    try {
      await runMutants(j, planned(n, 60_000), 2);
    } finally {
      order.push = push;
    }
    expect(before).toBe(0);
    expect(pools).toHaveLength(2);
    const first = (pools[0] ?? []).filter((s) => s.kind === "item").length;
    const second = (pools[1] ?? []).filter((s) => s.kind === "item").length;
    expect(first).toBe(3);
    expect(second).toBe(n - 3);
    // Every list that ran has a canary partner in its own pool's set, and no pool lends to another.
    for (const pool of pools) {
      const items = new Set(pool.flatMap((s) => (s.kind === "item" ? [s.item.mutant.id] : [])));
      const canaries = pool.filter((s) => s.kind === "canary");
      expect(canaries.length).toBeGreaterThan(0);
      for (const s of canaries) {
        if (s.kind === "canary") {
          expect(items.has(s.canary.planned.mutant.id)).toBe(true);
        }
      }
    }
    // Each pool has exactly its own poolCanaryCount, never a top-up (Phase 3 watchdog, PE-44),
    // so over both pools never fewer than one pool of all n would have had.
    expect((pools[0] ?? []).filter((s) => s.kind === "canary")).toHaveLength(poolCanaryCount(3));
    expect((pools[1] ?? []).filter((s) => s.kind === "canary")).toHaveLength(
      poolCanaryCount(n - 3),
    );
    expect(poolCanaries.size).toBeGreaterThanOrEqual(poolCanaryCount(n));
  });

  it("hostile from the moment the first pool drains: the further pool's canaries make it WF-E312", async () => {
    let fast = false;
    const forecast = () => (fast ? 1_000 : 10_000);
    const deadline = (3 + poolCanaryCount(3)) * 10_000 + 10_000 + TERM_GRACE_MS + 500;
    const push = order.push.bind(order);
    order.push = (...items: string[]) => {
      if (items.some((o) => o.startsWith("m:"))) {
        fast = true;
      }
      return push(...items);
    };
    failPools.add(2);
    try {
      await expect(
        runMutants(job(deadline, { forecast }), planned(12, 60_000), 2),
      ).rejects.toMatchObject({ failure: { code: "WF-E312" } });
    } finally {
      order.push = push;
    }
    expect(pools).toHaveLength(2);
  });

  it("an escalation wave keeps one pool: what does not fit is not-run/budget", async () => {
    let fast = false;
    const forecast = () => (fast ? 1_000 : 10_000);
    const push = order.push.bind(order);
    order.push = (...items: string[]) => {
      if (items.some((o) => o.startsWith("m:"))) {
        fast = true;
      }
      return push(...items);
    };
    const j = job((3 + canaryCount(3)) * 10_000 + 10_000 + TERM_GRACE_MS + 500, { forecast });
    try {
      await runMutants(j, planned(12, 60_000), 1);
    } finally {
      order.push = push;
    }
    expect(pools).toHaveLength(1);
    expect([...j.out.values()].filter((e) => e.statusReason === "budget").length).toBeGreaterThan(
      0,
    );
  });
});

describe("P4-D11: the serial phase is guarded like the pool", () => {
  it("re-runs mixed among confirmations, canaryCount(k) fresh canaries on started lists, its end canary last", async () => {
    let rerunAfterConfirm = 0;
    for (let trial = 0; trial < 40; trial++) {
      order.length = 0;
      pools.length = 0;
      poolCanaries.clear();
      Object.assign(behaviour, {
        pool: "suspicious",
        end: "suspicious",
        rerun: "pass",
        fresh: "pass",
      });
      const n = 8 + (trial % 15);
      const j = job(1e12, { suspicious: true });
      expect(await runMutants(j, planned(n, 1_000), 2)).toBe(true);
      const pool = (pools[0] ?? []).map(label);
      // The pool, then the end canary (one worker), then the serial phase.
      const serial = order.slice(pool.length + 1);
      const reruns = [...pool.filter(isCanary), order[pool.length] as string];
      const k = reruns.length + n;
      expect(serial.filter((o) => o.startsWith("m:"))).toHaveLength(n);
      expect(serial.filter((o) => reruns.includes(o))).toHaveLength(reruns.length);
      const freshRuns = serial.filter((o) => isCanary(o) && !reruns.includes(o));
      expect(freshRuns).toHaveLength(canaryCount(k) + 1);
      expect(isCanary(serial.at(-1) ?? "")).toBe(true);
      expect(reruns).not.toContain(serial.at(-1));
      const firstConfirm = serial.findIndex((o) => o.startsWith("m:"));
      if (serial.some((o, i) => reruns.includes(o) && i > firstConfirm)) {
        rerunAfterConfirm++;
      }
    }
    expect(rerunAfterConfirm).toBeGreaterThan(0);
  });

  it("a canary re-run the deadline stops is WF-E307, not WF-E312", async () => {
    Object.assign(behaviour, {
      pool: "suspicious",
      end: "suspicious",
      rerun: "unrun",
      fresh: "pass",
    });
    await expect(runMutants(job(1e12), planned(5, 1_000), 2)).rejects.toMatchObject({
      failure: { code: "WF-E307" },
    });
  });

  it("a fresh serial canary that fails is WF-E312, the confirmations' kills never scored", async () => {
    Object.assign(behaviour, {
      pool: "suspicious",
      end: "suspicious",
      rerun: "pass",
      fresh: "fail",
    });
    await expect(
      runMutants(job(1e12, { suspicious: true }), planned(5, 1_000), 2),
    ).rejects.toMatchObject({ failure: { code: "WF-E312" } });
  });
});

describe("P4-D17: the end wave runs after the pools have drained, two at once", () => {
  const at = (e: string) => events.indexOf(e);
  const endIds = () =>
    order.filter((o) => isCanary(o) && !poolCanaries.has(o.slice(2))).map((o) => o.slice(2));

  it("2 workers, a slow mutant: neither end canary starts before it ends, and they overlap", async () => {
    const p = planned(6, 1_000);
    for (const m of p) {
      delays.set(m.mutant.id, 5);
    }
    delays.set("m5", 60);
    await runMutants(job(1e12, { workers: 2 }), p, 2);
    const ends = endIds();
    // TC-EXE-060 (P4-D17): every pool run, mutant or pool canary, has ended before either end
    // canary starts.
    const poolRuns = [
      ...p.map((m) => `m:${m.mutant.id}`),
      ...[...poolCanaries].map((c) => `c:${c}`),
    ];
    for (const run of poolRuns) {
      for (const id of ends) {
        expect(at(`start c:${id}`), events.join("\n")).toBeGreaterThan(at(`end ${run}`));
      }
    }
    expect(ends).toHaveLength(2);
    const [a, b] = ends as [string, string];
    expect(Math.max(at(`start c:${a}`), at(`start c:${b}`))).toBeLessThan(
      Math.min(at(`end c:${a}`), at(`end c:${b}`)),
    );
  });

  it("1 worker: one end canary, after the last mutant, last of all", async () => {
    const p = planned(4, 1_000);
    delays.set("m3", 30);
    await runMutants(job(1e12, { workers: 1 }), p, 2);
    const ends = endIds();
    expect(ends).toHaveLength(1);
    expect(events.at(-1)).toBe(`end c:${ends[0]}`);
  });

  it("end canaries the deadline stops count as never run: WF-E307", async () => {
    Object.assign(behaviour, { end: "unrun" });
    await expect(runMutants(job(1e12, { workers: 2 }), planned(4, 1_000), 2)).rejects.toMatchObject(
      { failure: { code: "WF-E307" } },
    );
  });
});

describe("P4-D8, P4-D18: a suspicious fresh serial canary gets one re-run at 2T", () => {
  it("each suspicious fresh canary runs twice, the second time at 2T", async () => {
    Object.assign(behaviour, {
      pool: "suspicious",
      end: "suspicious",
      rerun: "pass",
      fresh: "suspicious",
    });
    const mocked = vi.mocked(
      (await import("../../../src/runners/run-canaries.ts")).runCanary as never,
    ) as unknown as { mock: { calls: unknown[][] } };
    const before = mocked.mock.calls.length;
    await runMutants(job(1e12), planned(4, 1_000), 2).catch(() => undefined);
    const calls = mocked.mock.calls.slice(before);
    const freshIds = new Set(
      calls
        .filter((c) => c[5] === 1_000)
        .map((c) => (c[3] as MockCanary).cid)
        .filter((id) => !poolCanaries.has(id)),
    );
    expect(freshIds.size).toBeGreaterThan(0);
    for (const id of freshIds) {
      const runs = calls.filter((c) => (c[3] as MockCanary).cid === id);
      expect(
        runs.map((c) => c[5]),
        id,
      ).toEqual([1_000, 2_000]);
    }
  });
});

describe("P4-D18: canaries that only time out are WF-E307, a real failure is WF-E312", () => {
  it("every canary times out at T and again at 2T: WF-E307 with the time hint", async () => {
    Object.assign(behaviour, {
      pool: "timeout",
      end: "timeout",
      rerun: "timeout",
      fresh: "timeout",
    });
    await expect(runMutants(job(1e12), planned(5, 1_000), 2)).rejects.toMatchObject({
      failure: {
        code: "WF-E307",
        message: expect.stringContaining("timed out at T and again at 2T"),
        hint: expect.stringContaining("minTimeout"),
      },
    });
  });

  it("timeouts plus one real failure: the failure wins, WF-E312", async () => {
    Object.assign(behaviour, { pool: "timeout", end: "timeout", rerun: "timeout", fresh: "fail" });
    await expect(runMutants(job(1e12), planned(5, 1_000), 2)).rejects.toMatchObject({
      failure: { code: "WF-E312" },
    });
  });
});

describe("P4-D17: a deadline after the pool, before the end wave, is never a score", () => {
  const fire = (when: "during" | "after") => {
    const ctl = new AbortController();
    deadlineAt = { ctl, when };
    return ctl;
  };

  it("every pool canary passed, the deadline cuts off the last mutant: WF-E307", async () => {
    const ctl = fire("during");
    const j = job(1e12, { deadline: ctl, workers: 2 });
    // 10 breaks, 6 pool canaries: 4 breaks are nobody's partner.
    await expect(runMutants(j, planned(10, 1_000), 2)).rejects.toMatchObject({
      failure: { code: "WF-E307" },
    });
    expect(ctl.signal.aborted).toBe(true);
    // The cut-off break is no partner, so no owed partner is missing: the end wave is.
    const cut = [...j.out.entries()].filter(([, e]) => e.status === "not-run");
    expect(cut.length).toBe(1);
    expect(isPartner(cut[0]?.[0] ?? ""), JSON.stringify({ cut, order })).toBe(false);
  });

  it("the deadline after the last pool task, nothing left out: the end wave is missing, WF-E307", async () => {
    const ctl = fire("after");
    const j = job(1e12, { deadline: ctl });
    await expect(runMutants(j, planned(4, 1_000), 2)).rejects.toMatchObject({
      failure: { code: "WF-E307" },
    });
    // Every mutant ran, every pool canary passed; only the end canary is missing from count.
    expect(mutantRuns()).toHaveLength(4);
    expect(j.stats.canaries).toEqual({ count: poolCanaryCount(4) + 1, passed: poolCanaryCount(4) });
  });

  it("the same in an escalation wave: the wave is dropped, nothing of it scores", async () => {
    const ctl = fire("after");
    const j = job(1e12, { deadline: ctl });
    const selected = planned(2, 1_000).map((p) => p.mutant);
    const reserve = planned(4, 1_000).map((p) => ({ ...p.mutant, id: `r${p.mutant.id}` }));
    for (const m of selected) {
      j.out.set(m.id, { status: "killed" } as never);
    }
    Object.assign(j.job, { mutants: selected, reserve });
    Object.assign(j.stats, { escalationsLeft: 5 });
    await escalate(
      j,
      (records) =>
        records.map((mutant) => ({
          mutant,
          selection: { tests: [`test/${mutant.id}.test.ts`], coveringTests: [] },
          timeoutMs: 1_000,
        })) as unknown as Planned[],
    );
    expect(j.out.get("rm0")).toMatchObject({
      status: "not-run",
      statusReason: "deadline",
      escalated: true,
    });
    expect(j.out.get("m0")).toMatchObject({ status: "killed" });
  });

  it("a pool canary that really failed still wins: WF-E312", async () => {
    const ctl = fire("after");
    failPools.add(1);
    await expect(
      runMutants(job(1e12, { deadline: ctl }), planned(4, 1_000), 2),
    ).rejects.toMatchObject({ failure: { code: "WF-E312" } });
  });
});

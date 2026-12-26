/**
 * The canaries a run should report, from the rule functions, never a pasted number (QA grid
 * group 1, jc-rebase 005a04cf). Per queue that ran: its random canaries plus its end wave of
 * min(2, workers) canaries (P4-D17); the main queue has poolCanaryCount(n) (PE-44), an escalation
 * wave (PR-3A-12) waveCanaryCount(n). A serial phase (a loaded machine can cause one) adds the
 * fresh canaries it planned, read from the run's own `serial-canaries` events, so the count stays
 * exact under load.
 */

import { createLogger, type Logger } from "../../src/core/log.ts";
import type { ExecutionSummary } from "../../src/core/run-types.ts";
import { poolCanaryCount, waveCanaryCount } from "../../src/runners/canary-placement.ts";

/** A logged `phase.done` event, as a plain object (from a recording logger or `--log-format json`). */
export type PhaseEvent = Readonly<Record<string, unknown>>;

export interface CanaryShape {
  /**
   * Mutants that entered the main queue's pool, the ones that run (PE-45): uncovered breaks never
   * enter it, so they never count.
   */
  readonly main: number;
  /** Mutants that ran in each escalation wave. */
  readonly waves?: readonly number[];
  /** Sandboxes the run used (each queue's end wave is min(2, workers)). */
  readonly workers?: number;
  /** The run's logged events: `serial-canaries` adds each serial phase's fresh canaries. */
  readonly events?: readonly PhaseEvent[];
}

export function expectedCanaries(shape: CanaryShape): number {
  // A run that logged its pools (`canary-pool`: how many breaks, and whether it was an escalation
  // wave) is counted pool by pool with the rule functions, so a pool the forecast cut short
  // (PE-43, PE-44) or a further pool is counted as the engine sized it, never from all planned
  // breaks. Each queue's end wave logs `canary-end`.
  const pools = (shape.events ?? []).filter((e) => e["phase"] === "canary-pool");
  if (pools.length > 0) {
    const sized = pools.reduce((sum, e) => {
      const n = Number(e["mutants"] ?? 0);
      return sum + (e["wave"] === true ? waveCanaryCount(n) : poolCanaryCount(n));
    }, 0);
    const endsRun = (shape.events ?? [])
      .filter((e) => e["phase"] === "canary-end" && e["canaries"] !== null)
      .reduce((sum, e) => sum + Number(e["canaries"] ?? 0), 0);
    const fresh = (shape.events ?? [])
      .filter((e) => e["phase"] === "serial-canaries")
      .reduce((sum, e) => sum + Number(e["planned"] ?? 0), 0);
    return sized + endsRun + fresh;
  }
  const ends = Math.min(2, Math.max(1, shape.workers ?? 1));
  const main = poolCanaryCount(shape.main) + ends;
  const waves = (shape.waves ?? [])
    .filter((n) => n > 0)
    .reduce((sum, n) => sum + waveCanaryCount(n) + ends, 0);
  const serial = (shape.events ?? [])
    .filter((e) => e["phase"] === "serial-canaries")
    .reduce((sum, e) => sum + Number(e["planned"] ?? 0), 0);
  return main + waves + serial;
}

/**
 * The independent half of the pool count (3A on canary-count-budget): what the report can prove
 * about the main pool sizes the engine logged. A break the reserve refused inside a pool and one
 * left out before any pool are both `not-run`, reason `budget` (run-mutants.ts), so the report
 * gives bounds, not the size: every break that ran, was invalid or was cut off by the deadline
 * entered a pool, and no uncovered break did. When no main break was left out at all, the sizes
 * must match exactly. Throws with the numbers when the logged sizes break a bound. Known limit:
 * when the budget cut a run short, a wrongly logged size within the bounds is not noticed; the
 * exact check on uncut runs covers the rule itself.
 */
export function checkPoolSizes(
  events: readonly PhaseEvent[],
  mutants: Iterable<{
    readonly status: string;
    readonly statusReason: string | null;
    readonly escalated?: boolean;
  }>,
): void {
  const pools = events.filter((e) => e["phase"] === "canary-pool" && e["wave"] !== true);
  if (pools.length === 0) {
    return;
  }
  const logged = pools.reduce((sum, e) => sum + Number(e["mutants"] ?? 0), 0);
  const main = [...mutants].filter((m) => m.escalated !== true && m.status !== "uncovered");
  const budget = main.filter((m) => m.status === "not-run" && m.statusReason === "budget").length;
  const atLeast = main.length - budget;
  const atMost = main.length;
  const fail = (why: string) => {
    throw new Error(
      `canary-count: the main pools logged ${logged} breaks, ${why} (${atLeast} ran, were invalid or were cut off by the deadline; ${budget} not-run/budget)`,
    );
  };
  if (logged < atLeast) {
    fail(`fewer than the ${atLeast} the report says entered one`);
  }
  if (logged > atMost) {
    fail(`more than the ${atMost} breaks that were not uncovered`);
  }
  if (budget === 0 && logged !== atLeast) {
    fail(`but nothing was left out, so exactly ${atLeast} entered one`);
  }
}

/**
 * End waves check themselves (principal engineer on canary-count-budget): every queue that logged a
 * pool (one per package and `wave` value) logged exactly one end wave, and every end wave that ran
 * planned min(2, workers) canaries. One the deadline kept from running logs `canaries: null`: allowed
 * only for an escalation wave, which is then dropped (P4-D17); in a main queue it is always red,
 * because such a run must end in WF-E307 and never have a score. Without
 * this, an engine that ran one end canary too few, or skipped an end wave, would lower the expected
 * count with it.
 */
export function checkEndWaves(events: readonly PhaseEvent[], workers: number): void {
  const key = (e: PhaseEvent) => `${String(e["package"])}|${e["wave"] === true}`;
  const queues = new Set(events.filter((e) => e["phase"] === "canary-pool").map(key));
  const ends = events.filter((e) => e["phase"] === "canary-end");
  const want = Math.min(2, Math.max(1, workers));
  for (const q of queues) {
    const mine = ends.filter((e) => key(e) === q);
    if (mine.length !== 1) {
      throw new Error(`canary-count: queue ${q} logged ${mine.length} end waves, not 1`);
    }
    const n = mine[0]?.["canaries"];
    if (n === null && !q.endsWith("|true")) {
      throw new Error(`canary-count: main queue ${q} has a score without its end wave`);
    }
    if (n !== null && Number(n) !== want) {
      throw new Error(`canary-count: queue ${q} planned ${String(n)} end canaries, not ${want}`);
    }
  }
}

/** The worker count a run logged (`startup-concurrent`), or undefined. */
export function workersFrom(events: readonly PhaseEvent[]): number | undefined {
  const e = events.find((x) => x["phase"] === "startup-concurrent");
  return e === undefined ? undefined : Number(e["workers"]);
}

/** The expected `{ count, passed }` of an honest engine run: every canary ran and passed. */
export function honestCanaries(
  summary: ExecutionSummary,
  events: readonly PhaseEvent[],
): { count: number; passed: number } {
  // Only breaks that entered a pool size it (PE-45): uncovered ones never run, so they never
  // count; breaks that ended invalid or timed out did enter it and stay in.
  checkPoolSizes(events, summary.mutants.values());
  checkEndWaves(events, summary.workers);
  const pooled = [...summary.mutants.values()].filter((m) => m.status !== "uncovered");
  const wave = pooled.filter((m) => m.escalated === true && m.status !== "not-run").length;
  const main = pooled.filter((m) => m.escalated !== true).length;
  const count = expectedCanaries({ main, waves: [wave], workers: summary.workers, events });
  return { count, passed: count };
}

/** A logger that keeps every `phase.done` event as a plain object. */
export function recordingLogger(): { logger: Logger; events: PhaseEvent[] } {
  const events: PhaseEvent[] = [];
  const logger = createLogger({
    verbosity: "debug",
    format: "json",
    write: (line: string) => {
      const e = JSON.parse(line) as { event: string };
      if (e.event === "phase.done") {
        events.push(e);
      }
    },
    clock: { now: () => Date.now(), monotonic: () => performance.now() },
  });
  return { logger, events };
}

/**
 * PE-49: `run.canaries` is run information, like the timings (free memory and re-runs change it),
 * so run-against-run JSON comparisons leave out exactly `run.canaries.count` and
 * `run.canaries.passed`, besides `timing` and `run.startedAt`. Before they go, each report must
 * show every canary passed and at least the main queue's canaries, so a missing one is never
 * unseen. Returns a copy without those four fields.
 */
export function withoutRunInfo(report: unknown): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(report)) as Record<string, unknown> & {
    run?: Record<string, unknown>;
    mutants?: ReadonlyArray<{ status: string; escalated?: boolean }>;
  };
  const canaries = copy.run?.["canaries"] as { count: number; passed: number } | undefined;
  // The main queue's pool: breaks that ran, never the uncovered ones (PE-45).
  const ran = (copy.mutants ?? []).filter(
    (m) => m.escalated !== true && m.status !== "not-run" && m.status !== "uncovered",
  );
  if (canaries !== undefined && ran.length > 0) {
    const main = ran.length;
    if (canaries.passed !== canaries.count || canaries.count < poolCanaryCount(main)) {
      throw new Error(
        `run.canaries ${JSON.stringify(canaries)}: every canary must pass, and at least poolCanaryCount(${main}) = ${poolCanaryCount(main)} must run`,
      );
    }
  }
  delete copy["timing"];
  if (copy.run !== undefined) {
    delete copy.run["startedAt"];
    if (canaries !== undefined) {
      const { count: _count, passed: _passed, ...rest } = canaries;
      copy.run["canaries"] = rest;
    }
  }
  return copy;
}

/**
 * Marked runs before the main pool (PS-149): the two baseline runs (run-baseline.ts), plus one
 * startup-measurement run per worker when the run logged `startup-concurrent`. That measurement
 * only happens with two or more workers (concurrentStartup returns null with one), so a
 * one-worker run has exactly two runs before its pool.
 */
export function preQueueRuns(events: readonly PhaseEvent[]): number {
  const startup = events
    .filter((e) => e["phase"] === "startup-concurrent")
    .reduce((sum, e) => sum + Number(e["workers"] ?? 0), 0);
  return 2 + startup;
}

/** Fresh canaries every serial phase of a run planned, from its `serial-canaries` events. */
export function serialFresh(events: readonly PhaseEvent[]): number {
  return events
    .filter((e) => e["phase"] === "serial-canaries")
    .reduce((sum, e) => sum + Number(e["planned"] ?? 0), 0);
}

/**
 * Marked runs of a run's pool phase, main queue (`wave` false) or escalation wave (true), from its
 * own `canary-pool` and `canary-end` events (PS-145, PS-147): every break in each pool, the pool's
 * canaries by the rule, and the end wave's canaries. A serial phase, with its re-runs,
 * confirmations and fresh canaries, is never part of it, so a slow machine cannot shift it.
 * `invalid` breaks entered the pool but never ran a test, so they leave no mark and come off.
 * `canaries` is the canary part alone, the runs a contended pool's serial phase re-runs.
 */
export function poolPhase(
  events: readonly PhaseEvent[],
  wave: boolean,
  invalid = 0,
): { runs: number; canaries: number } {
  let breaks = 0;
  let canaries = 0;
  for (const e of events) {
    if (e["phase"] === "canary-pool" && (e["wave"] === true) === wave) {
      const n = Number(e["mutants"] ?? 0);
      breaks += n;
      canaries += wave ? waveCanaryCount(n) : poolCanaryCount(n);
    }
    if (e["phase"] === "canary-end" && (e["wave"] === true) === wave && e["canaries"] !== null) {
      canaries += Number(e["canaries"] ?? 0);
    }
  }
  return { runs: breaks - invalid + canaries, canaries };
}

/** `phase.done` events from a `--debug --log-format json` stderr. */
export function eventsFromStderr(stderr: string): PhaseEvent[] {
  const out: PhaseEvent[] = [];
  for (const line of stderr.split("\n")) {
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const e = JSON.parse(line) as PhaseEvent;
      if (e["event"] === "phase.done") {
        out.push(e);
      }
    } catch {
      // A line that only looks like JSON is not an event.
    }
  }
  return out;
}

/**
 * Where canaries run (P3-W1, P4-D11): one placement rule for the TS/JS and the Python pools and
 * for the serial phase after them. Positions come from the run's CSPRNG, fresh per run and never
 * visible to a test (not in its env, argv or files); they are not part of any report, so the
 * report stays deterministic.
 */
import type { Run } from "./run-context.ts";

const MAX_EXTRA = 10;

/** 2 + floor(n / 10) canaries for n runs, at most 12 (P3-W1, the same in every language). */
export function canaryCount(n: number): number {
  return 2 + Math.min(MAX_EXTRA, Math.floor(n / 10));
}

const SMALL_POOL = 6;

/**
 * The pool canaries of a job's pool that will run k mutants, its first pool or its further one,
 * for the TS/JS and the Python pools alike (PE-43, PE-44): canaryCount(k), but a small pool gets
 * one per mutant up to 6, so a test honest only on its first or last runs rarely misses every
 * canary. Serial phases keep canaryCount, so this floor adds no serial runs.
 */
export function poolCanaryCount(k: number): number {
  return Math.max(2, Math.min(SMALL_POOL, k), canaryCount(k));
}

/** The pool canaries of an escalation wave of n mutants, unchanged: canaryCount(n) - 1, at least 1. */
export function waveCanaryCount(n: number): number {
  return Math.max(1, canaryCount(n) - 1);
}

/** A uniform integer in [0, n] from the run's CSPRNG. */
export function uniform(run: Pick<Run, "random">, n: number): number {
  return run.random(4).readUInt32BE(0) % (n + 1);
}

/**
 * Where each canary goes among `n` items, as the index of the item it runs before (`n`: after the
 * last one). Each position is uniform over [0, n]; one canary is forced into the last quarter,
 * [ceil(3n/4), n], so a test honest only for its first runs, or only for its last ones, meets a
 * canary it cannot place.
 */
export function canaryPositions(run: Pick<Run, "random">, n: number, count: number): number[] {
  const at = Array.from({ length: count }, () => uniform(run, n));
  if (count > 0) {
    const late = Math.ceil((3 * n) / 4);
    at[uniform(run, count - 1)] = late + uniform(run, n - late);
  }
  return at;
}

export type Placed<T, C> =
  | { readonly kind: "item"; readonly item: T }
  | { readonly kind: "canary"; readonly canary: C };

/**
 * `items` in their order with `canaries` at `canaryPositions`, and `tail`, when given, after the
 * last item and every drawn canary: the end canary that always runs last (P4-D11).
 */
export function interleave<T, C>(
  run: Pick<Run, "random">,
  items: readonly T[],
  canaries: readonly C[],
  tail: C | null = null,
): Placed<T, C>[] {
  const at = canaryPositions(run, items.length, canaries.length);
  const out: Placed<T, C>[] = [];
  for (let i = 0; i <= items.length; i++) {
    canaries.forEach((canary, k) => {
      if (at[k] === i) {
        out.push({ kind: "canary", canary });
      }
    });
    const item = items[i];
    if (i < items.length && item !== undefined) {
      out.push({ kind: "item", item });
    }
  }
  if (tail !== null) {
    out.push({ kind: "canary", canary: tail });
  }
  return out;
}

/**
 * The WF-E307 message when the deadline kept canaries from running, the same in every runner.
 * "None failed" is fixed: a canary that ran and did not pass is WF-E312 before this is built, so
 * there is deliberately no failed count. `unrun` counts every canary that never ran, a suspicious
 * one whose serial re-run the deadline stopped included.
 */
export function canaryShortfallMessage(ran: number, unrun: number): string {
  const planned = ran + unrun;
  return `the budget ran out before every canary ran (${ran} of ${planned} ran and passed, none failed, ${unrun} never ran), so the mutant results cannot be trusted`;
}

/**
 * P4-D18: the WF-E307 message when canaries only ran out of time. Each one counted here timed out
 * at T and again in its serial 2T re-run with nothing else wrong; that is a slow machine or a too
 * tight timeout, not tests that react to the harness, so it is cannot-measure, never WF-E312 and
 * never a score. Any canary that really failed is WF-E312 first.
 */
export function canaryTimeoutMessage(ran: number, timedOut: number, unrun: number): string {
  const planned = ran + timedOut + unrun;
  const never = unrun > 0 ? `, ${unrun} never ran` : "";
  return `${timedOut} canary run(s) timed out at T and again at 2T (${ran} of ${planned} ran and passed, none failed${never}), so the machine was too slow to measure the mutants`;
}

/** P4-D18: the fix line for canaries that only ran out of time. */
export const CANARY_TIME_HINT =
  "raise `budget` or `minTimeout` in wouldfail.config.json, or run fewer jobs at once (`--concurrency`)";

/**
 * PE-43: one partner mutant per pool canary, drawn by CSPRNG from `fitting` (the part of the
 * dispatch order the forecast says will fit, PE-43 final), distinct while there are enough, then
 * shared. A canary runs its partner's test list, and a statement canary edits its partner's site,
 * so every list a canary shows is one a mutant of the same pool really runs. Partners are owed
 * from planning: the reserve holds their time and never refuses them. Empty when nothing fits.
 * `carriers` (PE-55): the pool's mutants that can carry the text canary (`poolCarriers`).
 */
export function assignPartners<P>(
  run: Pick<Run, "random">,
  fitting: readonly P[],
  count: number,
  carriers: readonly P[] = [],
): P[] {
  if (fitting.length === 0 || count <= 0) {
    return [];
  }
  // PE-55: when the pool has mutants that can carry the text canary, the first partner is drawn
  // uniformly from them, so a pool with a carrier always has its text canary (before, a uniform
  // draw of 6 of 30 with one carrier missed it 4 times in 5). The rest are drawn as before from
  // the others, so partners stay distinct and the count and the test lists that run are those of
  // the same draw. Each edited file then gets a text canary at the CSPRNG's pick among the
  // carriers drawn from it (PE-54); with one carrier in the pool that pick is forced, which
  // cannot be helped and tells a test nothing it could not see from the edit itself.
  const eligible = carriers.filter((c) => fitting.includes(c));
  const first = eligible.length === 0 ? null : (eligible[uniform(run, eligible.length - 1)] as P);
  const order = fitting.filter((p) => p !== first);
  for (let i = order.length - 1; i > 0; i--) {
    const k = uniform(run, i);
    [order[i], order[k]] = [order[k] as P, order[i] as P];
  }
  const drawn = first === null ? order : [first, ...order];
  // The carrier's slot is shuffled in too, so no canary position marks the text canary.
  return shuffled(
    run,
    Array.from({ length: count }, (_, i) => drawn[i % drawn.length] as P),
  );
}

/** PE-43: the partner of a serial fresh canary or an end canary, uniform over started mutants. */
export function drawStarted<P>(run: Pick<Run, "random">, started: readonly P[]): P | null {
  return started.length === 0 ? null : (started[uniform(run, started.length - 1)] as P);
}

/**
 * PE-43: the WF-E307 message when the deadline kept owed partners from running. A canary already
 * showed their test lists, so leaving them out would leave a list only a canary ran.
 */
export function partnerShortfallMessage(owed: number, unrun: number): string {
  return `the budget ran out before every mutant a canary stands in for ran (${owed - unrun} of ${owed} ran, ${unrun} never ran), so the mutant results cannot be trusted`;
}

/** The items in a uniformly random order (Fisher-Yates over the run's CSPRNG). */
export function shuffled<T>(run: Pick<Run, "random">, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const k = uniform(run, i);
    [out[i], out[k]] = [out[k] as T, out[i] as T];
  }
  return out;
}

/**
 * PE-43 placement: a pool's run order. Mutants have no fixed places in a pool (every one is
 * forecast to run, so the order decides nothing about which do), so a plan or `--dry-run` gives
 * no order away. One canary and its partner, chosen by CSPRNG, take two random places in the last
 * quarter, in random order; every other mutant and canary is shuffled uniformly over the rest. So
 * a canary comes before its partner with chance 1/2 wherever the partner sits in plan order, and
 * a test honest only for its first runs still meets a late canary (B1). A pool too small for two
 * places in its last quarter takes the pair anywhere, both orders still equally likely.
 * `partnerOf` returns the item (by identity) a canary runs the list of.
 */
export function shufflePool<T, C>(
  run: Pick<Run, "random">,
  items: readonly T[],
  canaries: readonly C[],
  partnerOf: (canary: C) => T,
): Placed<T, C>[] {
  const all: Placed<T, C>[] = [
    ...items.map((item) => ({ kind: "item" as const, item })),
    ...canaries.map((canary) => ({ kind: "canary" as const, canary })),
  ];
  if (canaries.length === 0) {
    return shuffled(run, all);
  }
  const chosen = canaries[uniform(run, canaries.length - 1)] as C;
  const partner = partnerOf(chosen);
  const pairCanary = all.find((s) => s.kind === "canary" && s.canary === chosen) as Placed<T, C>;
  const pairItem = all.find((s) => s.kind === "item" && s.item === partner);
  const pair = pairItem === undefined ? [pairCanary] : [pairCanary, pairItem];
  const rest = all.filter((s) => !pair.includes(s));
  const slots = all.length;
  const late = Math.ceil((3 * slots) / 4);
  // Two distinct places for the pair: in the last quarter when it has room, else anywhere.
  const range =
    slots - late >= pair.length ? { from: late, size: slots - late } : { from: 0, size: slots };
  const picks = shuffled(
    run,
    Array.from({ length: range.size }, (_, i) => range.from + i),
  ).slice(0, pair.length);
  const order = shuffled(run, pair);
  const out: Array<Placed<T, C> | undefined> = new Array(slots).fill(undefined);
  picks.forEach((slot, i) => {
    out[slot] = order[i];
  });
  const others = shuffled(run, rest);
  let next = 0;
  for (let i = 0; i < slots; i++) {
    if (out[i] === undefined) {
      out[i] = others[next++];
    }
  }
  return out as Placed<T, C>[];
}

/** P4-D17: how many canaries run together once a pool has drained: two, or one with one worker. */
export const drainCount = (workers: number): number => (workers >= 2 ? 2 : 1);

/**
 * P4-D17: the canaries that run together after a pool has fully drained, before its serial phase:
 * distinct CSPRNG picks among the pool's own canaries. One canary alone after the drain is a phase
 * a test can see (nothing else is running); two at once look like the pool.
 */
export function drainPicks<C>(run: Pick<Run, "random">, picks: readonly C[], workers: number): C[] {
  const left = [...picks];
  const out: C[] = [];
  for (let i = 0; i < Math.min(drainCount(workers), picks.length); i++) {
    const j = uniform(run, left.length - 1);
    out.push(left[j] as C);
    left.splice(j, 1);
  }
  return out;
}

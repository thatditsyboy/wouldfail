/**
 * Canaries first, then the mutant pool and the confirmation of suspicious kills for one pytest
 * package (02 §2.7, SEC-63a, M-08), mirroring the JS flow with pytest attempts.
 */
import {
  isLastResort,
  type MutantRecord,
  NO_CANARY_SITE,
  UNCONFIRMED_KILL,
} from "../core/mutant-types.ts";
import type { Classified, MutantExecution } from "../core/run-types.ts";
import { runPool } from "../exec/pool.ts";
import { TERM_GRACE_MS } from "../exec/supervisor.ts";
import {
  CANARY_TIME_HINT,
  canaryCount,
  canaryShortfallMessage,
  canaryTimeoutMessage,
  drainPicks,
  interleave,
  partnerShortfallMessage,
  poolCanaryCount,
  shufflePool,
  uniform,
  waveCanaryCount,
} from "./canary-placement.ts";
import { chooseCanaries, mutantBytes, type PyContext, pytestAttempt } from "./pytest-attempt.ts";
import { execution, isPlainTimeout, notRun, type Planned } from "./run-attempt.ts";
import { failedKinds } from "./run-canaries.ts";
import type { DropWhy, JobStats } from "./run-context.ts";
import { ExecutionStop, INTERRUPTED, type Run, stop } from "./run-context.ts";

type PyCanaryPick = ReturnType<typeof chooseCanaries>[number];

/** One canary run in `worker`; a failure M-08 would confirm is marked `suspicious`. */
async function canaryRunPy(
  run: Run,
  ctx: PyContext,
  c: PyCanaryPick,
  worker: number,
  timeoutMs: number = c.planned.timeoutMs,
) {
  const a = await pytestAttempt(
    run,
    ctx,
    worker,
    c.planned.mutant.file,
    c.bytes,
    c.planned,
    timeoutMs,
  );
  const mode = ctx.job.cmd === null ? "runner" : "cmd";
  const passed = run.deps.classifier.canaryPassed(a.classified, a.observation, mode);
  run.deps.logger.event("phase.done", {
    phase: `canary-${c.kind}`,
    file: c.planned.mutant.file,
    status: a.classified.status,
    reason: a.classified.statusReason,
    passed,
  });
  const context = {
    startedDirty: false,
    output: a.observation.output,
    contention: a.observation.contention === true,
  };
  const suspicious = !passed && run.deps.classifier.needsConfirmation(a.classified, context);
  return { kind: c.kind, passed, classified: a.classified, suspicious };
}

export type PyCanaryResult = Awaited<ReturnType<typeof canaryRunPy>>;

/**
 * The canary verdict (as `settleCanaries` and `judgeCanaries` give it for JS). `settled` holds one
 * entry per planned canary: its last run, or null when the deadline kept it from running or
 * stopped it (review delta n1, 84ae064 for JS). Any canary that ran and did not pass is WF-E312,
 * deadline or not, and so is a job with no canary at all; otherwise a canary that never ran leaves
 * the run unvalidated: WF-E307, never a score. An interrupt wins over both.
 */
export function judgeCanariesPy(
  run: Run,
  stats: JobStats,
  planned: number,
  settled: ReadonlyArray<PyCanaryResult | null>,
  optional = false,
): boolean {
  if (run.control.signal.aborted) {
    throw new ExecutionStop(INTERRUPTED);
  }
  const done = settled.filter((r): r is PyCanaryResult => r !== null);
  const passed = done.filter((r) => r.passed).length;
  // P4-D18: a canary whose last run is a plain timeout (its 2T re-run timed out too) only ran out
  // of time. Every other non-pass is a real failure, and any real failure wins.
  const timedOut = done.filter((r) => !r.passed && isPlainTimeout(r.classified)).length;
  const failed = done.length - passed - timedOut;
  stats.canaries.count += done.length;
  stats.canaries.passed += passed;
  if (failed > 0 || planned === 0) {
    // Review delta m2, as in the JS flow: name the canary kinds that died and how.
    const why = done.every((r) => r.passed) ? "" : `; ${failedKinds(done)}`;
    stop(
      "WF-E312",
      `tests react to the mutation harness or are nondeterministic (${passed} of ${done.length} canaries passed${why})`,
      "remove tests that inspect source text, file hashes or mtimes, count their runs, or change behaviour between runs",
      "repo",
    );
  }
  const unrun = planned - done.length;
  if (unrun > 0 || timedOut > 0) {
    if (optional) {
      // An escalation wave is extra: its results are dropped to not-run/deadline by the caller,
      // which records why (P4-D15 unknowns; WF-W210 names it). Canaries that never ran or only timed out stay out of the
      // count; a wave canary that ran and failed was WF-E312 above, before any drop.
      stats.canaries.count -= timedOut;
      stats.dropWhy = timedOut > 0 ? "canary" : "time";
      return false;
    }
    stats.canaries.count += unrun;
    if (timedOut > 0) {
      stop("WF-E307", canaryTimeoutMessage(passed, timedOut, unrun), CANARY_TIME_HINT, "repo");
    }
    stop(
      "WF-E307",
      canaryShortfallMessage(done.length, unrun),
      "raise `budget` in wouldfail.config.json, or narrow the change",
      "repo",
    );
  }
  // WF-W220: only text canaries whose results are kept count; a dropped wave's never do.
  stats.textCanaries.kept += done.filter((r) => r.kind === "text").length;
  return true;
}

/**
 * One pool's run order (PE-43 placement): its mutants and canaries shuffled by CSPRNG, with one
 * canary and its partner (the mutant whose site it edits and whose tests it runs) at random
 * places in the last quarter, in random order. Mutants keep no known place, so `--dry-run` gives
 * no order away, and a canary is before or after its partner with chance 1/2.
 */
export function poolOrderPy<C extends { readonly planned: Planned }>(
  run: Run,
  planned: readonly Planned[],
  picks: readonly C[],
): Array<{ kind: "mutant"; p: Planned } | { kind: "canary"; c: C }> {
  return shufflePool(run, planned, picks, (c) => c.planned).map((s) =>
    s.kind === "item"
      ? { kind: "mutant" as const, p: s.item }
      : { kind: "canary" as const, c: s.canary },
  );
}

/** The end canary after the whole serial phase: one of the pool canaries, by CSPRNG. */
export function finalPick<C>(run: Run, picks: readonly C[]): C | null {
  return picks.length === 0 ? null : (picks[uniform(run, picks.length - 1)] as C);
}

/** A run's forecast cost: the measured forecast, capped at T. */
export const costOf =
  (forecast: (p: Planned) => number = (p) => p.timeoutMs) =>
  (p: Planned): number =>
    Math.min(p.timeoutMs, forecast(p));

/**
 * PE-43 final: the longest prefix of the dispatch order the forecast says will fit, with its
 * canaries over W and the end wave (drain pair and end canary) held from the start. That prefix
 * is one pool; its canaries' partners are drawn only from it, so every list a canary shows is one
 * a mutant of the same pool really runs. Empty when not even one mutant fits.
 */
export function fittingPrefixPy(
  run: Run,
  planned: readonly Planned[],
  cost: (p: Planned) => number,
  want: (n: number) => number,
): Planned[] {
  const workers = Math.max(1, run.space.sandboxes.length);
  const remaining = run.input.deadline - run.deps.monotonic() - TERM_GRACE_MS;
  let sum = 0;
  let longest = 0;
  let best = 0;
  planned.forEach((p, i) => {
    const c = cost(p);
    sum += c;
    longest = Math.max(longest, c);
    const need = Math.ceil((sum + want(i + 1) * longest) / workers) + 2 * longest;
    if (need <= remaining && best === i) {
      best = i + 1;
    }
  });
  return planned.slice(0, best);
}

type Slot = { kind: "mutant"; p: Planned } | { kind: "canary"; c: PyCanaryPick };

/**
 * Deadline time held back for what must still run before the mutant results can be trusted, as
 * forecast from measured run times (`PyContext.forecast`: the concurrent startup plus the
 * selected tests' baseline time, capped at T), not the worst-case T, which one slow baseline
 * sample inflates: the canaries not started yet (in waves of W), their partners not started yet
 * (PE-43: owed, never refused), the drain canaries (P4-D17, one wave), the end canary, and only
 * what is
 * actually owed: each suspicious canary's serial 2T re-run, each serial 2T confirmation, and the
 * fresh canaries the serial phase will add for them (P4-D11). A mutant starts only if all of that
 * still fits after its own forecast; otherwise it is `not-run/budget`. A forecast too low only
 * lets the real deadline stop a canary, which is WF-E307, never a score.
 */
export function canaryReservePy(
  run: Run,
  picks: readonly PyCanaryPick[],
  forecast: (p: Planned) => number = (p) => p.timeoutMs,
) {
  const cost = costOf(forecast);
  let left = picks.length;
  // PE-43: the canaries' partners are owed from planning: never refused, their time held.
  const partners = new Set(picks.map((c) => c.planned));
  let partnerMs = [...partners].reduce((ms, p) => ms + cost(p), 0);
  let owedMs = 0;
  let owedRuns = 0;
  const longest = Math.max(0, ...picks.map((c) => cost(c.planned)));
  const workers = Math.max(1, run.space.sandboxes.length);
  return {
    cost,
    started: () => {
      left = Math.max(0, left - 1);
    },
    isPartner: (p: Planned) => partners.has(p),
    /** A partner began its run: its time is no longer held. */
    partnerStarted: (p: Planned) => {
      if (partners.delete(p)) {
        partnerMs -= cost(p);
      }
    },
    /** A serial 2T run is owed after the pool: a confirmation or a suspicious canary's re-run. */
    owe: (p: Planned) => {
      owedMs += 2 * cost(p);
      owedRuns += 1;
    },
    allows: (ms: number) => {
      const remaining = run.input.deadline - run.deps.monotonic();
      const waves = left === 0 ? 0 : Math.ceil(left / workers) * longest;
      const serialCanaries = owedRuns === 0 ? 0 : canaryCount(owedRuns) * longest;
      // The drain canaries (P4-D17, one wave) and the end canary come after every mutant.
      const owedPartners = Math.ceil(partnerMs / workers);
      const needed =
        waves + owedPartners + longest + longest + owedMs + serialCanaries + TERM_GRACE_MS;
      return remaining - ms >= needed;
    },
  };
}

/** The interleaved pool: mutants (inside the reserve) and canaries, W at a time. */
async function poolPy(
  run: Run,
  ctx: PyContext,
  slots: readonly Slot[],
  picks: readonly PyCanaryPick[],
  stats: JobStats,
) {
  const reserve = canaryReservePy(run, picks, ctx.forecast);
  const local = new AbortController();
  const stopAll = () => local.abort();
  if (run.deadline.signal.aborted) {
    local.abort();
  } else {
    run.deadline.signal.addEventListener("abort", stopAll, { once: true });
  }
  const confirm: Confirm[] = [];
  const first = new Map<PyCanaryPick, PyCanaryResult>();
  const done = new Map<Planned, MutantExecution>();
  try {
    await runPool(
      slots,
      { workers: run.space.sandboxes.length, signal: local.signal },
      async (slot, worker) => {
        if (slot.kind === "canary") {
          reserve.started();
          const r = await canaryRunPy(run, ctx, slot.c, worker);
          if (r.classified.status !== "not-run") {
            first.set(slot.c, r);
            if (r.suspicious) {
              reserve.owe(slot.c.planned);
            } else if (!r.passed) {
              // A sure canary failure is WF-E312 whatever the mutants say: stop starting more.
              local.abort();
            }
          }
          return;
        }
        const p = slot.p;
        if (reserve.isPartner(p)) {
          reserve.partnerStarted(p);
        } else if (!reserve.allows(reserve.cost(p))) {
          stats.incomplete = true;
          done.set(p, execution(run, p, notRun("budget"), 0, false));
          return;
        }
        const a = await pytestAttempt(
          run,
          ctx,
          worker,
          p.mutant.file,
          mutantBytes(ctx, p.mutant),
          p,
          p.timeoutMs,
        );
        if (isPlainTimeout(a.classified)) {
          run.deps.logger.event("phase.done", {
            phase: "timeout",
            mutant: p.mutant.id,
            timeoutMs: p.timeoutMs,
          });
        }
        if (
          run.deps.classifier.needsConfirmation(a.classified, {
            startedDirty: false,
            output: a.observation.output,
            contention: a.observation.contention === true,
          })
        ) {
          confirm.push({ p, first: a.classified });
          reserve.owe(p);
        }
        done.set(p, execution(run, p, a.classified, a.observation.durationMs, false));
      },
    );
  } finally {
    run.deadline.signal.removeEventListener("abort", stopAll);
  }
  return { first, done, confirm };
}

/**
 * PE-44: how many canaries each pool of a wave asks for. A job's main pool and its one further
 * pool get `poolCanaryCount`; an escalation wave keeps its count (`waveCanaryCount`) and has no
 * further pool. Serial phases keep `canaryCount`.
 */
export function poolWantsPy(wave: boolean): Array<(n: number) => number> {
  return wave ? [waveCanaryCount] : [poolCanaryCount, poolCanaryCount];
}

type PoolRun = Awaited<ReturnType<typeof poolPy>> & { readonly picks: PyCanaryPick[] };

/**
 * One pool of a wave (PE-43 final): the dispatch prefix the forecast says will fit, its canaries
 * placed on partners from that prefix only, shuffled (`poolOrderPy`), run. Null when not even one
 * mutant fits. The mutants it ran or refused are written to `out`.
 */
async function onePoolPy(
  run: Run,
  ctx: PyContext,
  planned: readonly Planned[],
  want: (n: number) => number,
  out: Map<string, MutantExecution>,
  stats: JobStats,
  wave: boolean,
): Promise<{ pool: PoolRun; size: number } | null | "no-site"> {
  const fit = fittingPrefixPy(run, planned, costOf(ctx.forecast), want);
  if (fit.length === 0) {
    return null;
  }
  const picks = chooseCanaries(run, ctx, fit, want(fit.length));
  if (picks.length < want(fit.length)) {
    if (wave && picks.length === 0) {
      // A wave's canaries sit on its own lines (each is also its partner, PE-43), so a wave whose
      // lines cannot take one is a fact about the change: the whole wave is dropped before any of
      // its breaks run, its breaks P4-D15 unknowns (coordinator ruling, option 2).
      return "no-site";
    }
    if (wave) {
      // PE-45 for a wave: with one site placed, sites are reused up to the count (deliverCount),
      // so a short count here can only be a wouldfail bug.
      stop(
        "WF-E307",
        `only ${picks.length} of the ${want(fit.length)} canaries an extra round of ${fit.length} mutants needs could be placed, so the mutant results cannot be trusted`,
        "this is a wouldfail bug: please report it with the output of --debug",
        "internal",
      );
    }
    // PE-45 (amended): a job's pool places its full count, sites reused, or nothing is trusted.
    stop(
      "WF-E307",
      `only ${picks.length} of ${want(fit.length)} pool canaries could be placed in the changed Python code, so the mutant results cannot be trusted`,
      "make sure the changed Python functions are reached by tests and can be edited (a dead store must compile)",
      "repo",
    );
  }
  const r = await poolPy(run, ctx, poolOrderPy(run, fit, picks), picks, stats);
  for (const p of fit) {
    const e = r.done.get(p);
    if (e === undefined) {
      stats.incomplete = true;
    }
    out.set(p.mutant.id, e ?? execution(run, p, notRun("budget"), 0, false));
  }
  return { pool: { ...r, picks }, size: fit.length };
}

/**
 * PE-43: a partner a pool canary stands in for never ran, so the pool is not measured (WF-E307).
 * The pool's canaries are counted first, as the JS flow counts them (`canaryVerdict`): the report
 * then shows how many were planned and passed, instead of none.
 */
export function stopForUnrunPartners(
  stats: JobStats,
  picks: readonly PyCanaryPick[],
  ran: readonly PyCanaryResult[],
  unrun: number,
): never {
  stats.canaries.count += picks.length;
  stats.canaries.passed += ran.filter((r) => r.passed).length;
  const owed = new Set(picks.map((c) => c.planned)).size;
  return stop(
    "WF-E307",
    partnerShortfallMessage(owed, unrun),
    "raise `budget` in wouldfail.config.json, or narrow the change",
    "repo",
  );
}

/** PE-43: partners (owed from planning) that never ran: a canary showed a list nothing else ran. */
function unrunPartners(pool: PoolRun): number {
  const partners = new Set(pool.picks.map((c) => c.planned));
  return [...partners].filter((p) => (pool.done.get(p)?.status ?? "not-run") === "not-run").length;
}

/**
 * The mutants of one pytest wave, in pools (PE-43 final): the dispatch prefix the forecast says
 * will fit is the first pool, with `canaryCount` canaries whose partners come from it; what is
 * left may run once more as a further pool with its own `poolCanaryCount(k)` canaries (PE-44; never
 * for an escalation wave); the rest is `not-run/budget`. A canary that fails for sure stops the
 * run (WF-E312); a partner that never ran leaves it unmeasured (WF-E307). After the last pool the
 * drain pair runs (P4-D17), then the serial phase in worker 0 (`serialPhasePy`, P4-D11), guarded
 * like the pool, and last the end canary. `minCanaries < 2` marks an escalation wave, whose
 * results the caller drops when its canaries could not all run; it returns false then.
 */
export async function runMutantsPy(
  run: Run,
  ctx: PyContext,
  planned: readonly Planned[],
  out: Map<string, MutantExecution>,
  stats: JobStats,
  minCanaries = 2,
): Promise<boolean> {
  const wave = minCanaries < 2;
  const wants = poolWantsPy(wave);
  const pools: PoolRun[] = [];
  let rest = planned;
  for (const want of wants) {
    if (rest.length === 0 || run.deadline.signal.aborted) {
      break;
    }
    const one = await onePoolPy(run, ctx, rest, want, out, stats, wave);
    if (one === "no-site") {
      stats.dropWhy = "no-site";
      return false;
    }
    if (one === null) {
      break;
    }
    pools.push(one.pool);
    rest = rest.slice(one.size);
    const ran = [...one.pool.first.values()];
    // A sure failure among the canaries that ran ends the run before anything else is spent.
    if (ran.some((r) => !r.passed && !r.suspicious)) {
      return judgeCanariesPy(run, stats, one.pool.picks.length, ran);
    }
    const unrun = unrunPartners(one.pool);
    if (unrun > 0) {
      if (wave) {
        stats.dropWhy = "time";
        return false;
      }
      stopForUnrunPartners(stats, one.pool.picks, ran, unrun);
    }
  }
  for (const p of rest) {
    stats.incomplete = true;
    out.set(p.mutant.id, execution(run, p, notRun("budget"), 0, false));
  }
  if (pools.length === 0) {
    // Not even one mutant fits with its canaries: nothing can be measured.
    if (wave) {
      // A dropped escalation wave: its canaries never ran, so they are not counted (its breaks stay P4-D15 unknowns).
      stats.dropWhy = "time";
      return false;
    }
    return judgeCanariesPy(run, stats, 1, []);
  }
  return finishWavePy(run, ctx, pools, out, stats, wave);
}

/** After the last pool: the drain pair, the serial phase, the end canary, then the verdict. */
async function finishWavePy(
  run: Run,
  ctx: PyContext,
  pools: readonly PoolRun[],
  out: Map<string, MutantExecution>,
  stats: JobStats,
  wave: boolean,
): Promise<boolean> {
  const picks = pools.flatMap((p) => p.picks);
  const first = new Map(pools.flatMap((p) => [...p.first]));
  const confirm = pools.flatMap((p) => p.confirm);
  const final = finalPick(run, picks);
  // P4-D17: the pool has fully drained; two canaries now run at once, before the serial phase.
  const drain = drainPicks(run, picks, run.space.sandboxes.length);
  const drained = await drainCanariesPy(run, ctx, drain);
  if (drained.some((r) => r !== null && !r.passed && !r.suspicious)) {
    return judgeCanariesPy(run, stats, picks.length + drain.length, [
      ...first.values(),
      ...drained,
    ]);
  }
  const serial = await serialPhasePy(run, ctx, picks, first, confirm, out, stats);
  const settled = [...serial.settled];
  for (const [i, c] of drain.entries()) {
    settled.push(await settleCanaryPy(run, ctx, c, drained[i] ?? null));
  }
  // The end canary: after the last mutant and the whole serial phase, always.
  if (final !== null) {
    const r = run.deadline.signal.aborted ? null : await canaryRunPy(run, ctx, final, 0);
    settled.push(
      await settleCanaryPy(
        run,
        ctx,
        final,
        r === null || r.classified.status === "not-run" ? null : r,
      ),
    );
  }
  return judgeCanariesPy(
    run,
    stats,
    picks.length + drain.length + serial.fresh + (final === null ? 0 : 1),
    settled,
    wave,
  );
}

/**
 * P4-D17: the drain canaries, all at once in their own workers, once nothing else runs. A canary
 * the deadline stopped is null: it never ran. Suspicious ones are settled serially later.
 */
async function drainCanariesPy(
  run: Run,
  ctx: PyContext,
  drain: readonly PyCanaryPick[],
): Promise<Array<PyCanaryResult | null>> {
  if (drain.length === 0 || run.deadline.signal.aborted) {
    return drain.map(() => null);
  }
  const started = run.deps.monotonic();
  const results = await Promise.all(drain.map((c, worker) => canaryRunPy(run, ctx, c, worker)));
  run.deps.logger.event("phase.done", {
    phase: "drain-canaries",
    count: drain.length,
    ms: Math.round(run.deps.monotonic() - started),
  });
  return results.map((r) => (r.classified.status === "not-run" ? null : r));
}

/** A canary's first run, then (if it failed with a reason M-08 confirms) one serial 2T re-run. */
async function settleCanaryPy(
  run: Run,
  ctx: PyContext,
  c: PyCanaryPick,
  result: PyCanaryResult | null,
): Promise<PyCanaryResult | null> {
  if (result === null || !result.suspicious) {
    return result;
  }
  if (run.deadline.signal.aborted) {
    return null;
  }
  const again = await canaryRunPy(run, ctx, c, 0, c.planned.timeoutMs * 2);
  return again.classified.status === "not-run" ? null : again;
}

export type Confirm = { readonly p: Planned; readonly first: Classified };

export type SerialRun =
  | { readonly kind: "confirm"; readonly c: Confirm }
  | { readonly kind: "rerun"; readonly pick: PyCanaryPick }
  | { readonly kind: "fresh"; readonly pick: PyCanaryPick };

/** The serial phase's order (P4-D11): confirmations, re-runs mixed in, fresh canaries placed. */
export function serialOrderPy(
  run: Run,
  picks: readonly PyCanaryPick[],
  first: ReadonlyMap<PyCanaryPick, { readonly suspicious: boolean }>,
  confirm: readonly Confirm[],
): { readonly order: SerialRun[]; readonly fresh: SerialRun[] } {
  const confirms: SerialRun[] = [...confirm]
    .sort((a, b) => (a.p.mutant.id < b.p.mutant.id ? -1 : 1))
    .map((c) => ({ kind: "confirm", c }));
  const reruns: SerialRun[] = picks
    .filter((c) => first.get(c)?.suspicious === true)
    .map((pick) => ({ kind: "rerun", pick }));
  const mixed = interleave(run, confirms, reruns).map((s) =>
    s.kind === "item" ? s.item : s.canary,
  );
  const fresh: SerialRun[] =
    mixed.length === 0 || picks.length === 0
      ? []
      : Array.from({ length: canaryCount(mixed.length) }, () => ({
          kind: "fresh" as const,
          pick: picks[uniform(run, picks.length - 1)] as PyCanaryPick,
        }));
  const order = interleave(run, mixed, fresh).map((s) => (s.kind === "item" ? s.item : s.canary));
  return { order, fresh };
}

/**
 * The serial phase after the pool, in worker 0, guarded like the pool (P4-D11): the 2T
 * confirmations (M-08, P4-D8) and the 2T re-runs of suspicious canaries (PR-3A-15), the re-runs
 * mixed in at CSPRNG positions, never first as a block; then 2 + floor(k/10) fresh canaries for
 * its k runs at CSPRNG positions, one in its last quarter. No serial runs, no fresh canaries.
 * `confirmKill` decides each confirmation (P4-D7, P4-D10); one the deadline stops is
 * `not-run/unconfirmed-kill` (P4-D15 decides it both ways), and a canary it stops is WF-E307.
 */
async function serialPhasePy(
  run: Run,
  ctx: PyContext,
  picks: readonly PyCanaryPick[],
  first: ReadonlyMap<PyCanaryPick, PyCanaryResult>,
  confirm: readonly Confirm[],
  out: Map<string, MutantExecution>,
  stats: JobStats,
): Promise<{ settled: Array<PyCanaryResult | null>; fresh: number }> {
  const { order, fresh } = serialOrderPy(run, picks, first, confirm);
  const rerunOf = new Map<PyCanaryPick, PyCanaryResult | null>();
  const freshResults: Array<PyCanaryResult | null> = [];
  for (const step of order) {
    if (step.kind === "confirm") {
      await confirmOnePy(run, ctx, step.c, out, stats);
    } else if (step.kind === "rerun") {
      rerunOf.set(
        step.pick,
        await settleCanaryPy(run, ctx, step.pick, first.get(step.pick) ?? null),
      );
    } else {
      const r = run.deadline.signal.aborted ? null : await canaryRunPy(run, ctx, step.pick, 0);
      freshResults.push(
        await settleCanaryPy(
          run,
          ctx,
          step.pick,
          r === null || r.classified.status === "not-run" ? null : r,
        ),
      );
    }
  }
  const settled = picks.map((c) =>
    rerunOf.has(c) ? (rerunOf.get(c) ?? null) : (first.get(c) ?? null),
  );
  return { settled: [...settled, ...freshResults], fresh: fresh.length };
}

/** One serial 2T confirmation; `confirmKill` decides (M-08, P4-D7, P4-D8, P4-D10). */
async function confirmOnePy(
  run: Run,
  ctx: PyContext,
  c: Confirm,
  out: Map<string, MutantExecution>,
  stats: JobStats,
): Promise<void> {
  if (run.deadline.signal.aborted) {
    stats.incomplete = true;
    out.set(c.p.mutant.id, execution(run, c.p, notRun(UNCONFIRMED_KILL), 0, false));
    return;
  }
  const again = await pytestAttempt(
    run,
    ctx,
    0,
    c.p.mutant.file,
    mutantBytes(ctx, c.p.mutant),
    c.p,
    c.p.timeoutMs * 2,
  );
  const ms = again.observation.durationMs;
  if (again.classified.status === "not-run") {
    stats.incomplete = true;
    out.set(c.p.mutant.id, execution(run, c.p, notRun(UNCONFIRMED_KILL), ms, false));
    return;
  }
  const decided = run.deps.classifier.confirmKill(c.first, again.classified);
  const timedOut = isPlainTimeout(c.first);
  run.deps.logger.event("phase.done", {
    phase: timedOut ? "confirm-timeout" : "confirm-kill",
    mutant: c.p.mutant.id,
    first: c.first.statusReason ?? c.first.status,
    rerun: again.classified.status,
    timeoutMs: c.p.timeoutMs * 2,
  });
  const twice = timedOut && decided.status === "timeout";
  out.set(c.p.mutant.id, execution(run, c.p, decided, ms, twice));
}

const CAUGHT = new Set(["killed", "timeout"]);

/**
 * PR-3A-12 for Python, as `escalate` does for TS/JS: when every selected mutant of a changed line
 * is caught and the line has another valid candidate, that candidate runs too, once per line, in
 * priority order, within the remaining `maxMutants` (shared with every job) and the global
 * deadline. One the deadline stops is reported `not-run/deadline` with `escalated: true`
 * (PLAN §3.6.19): out of the score and the 50% share, but P4-D15 decides it both ways.
 */
export async function escalatePy(
  run: Run,
  ctx: PyContext,
  out: Map<string, MutantExecution>,
  stats: JobStats,
  planFor: (records: readonly MutantRecord[], into: Map<string, MutantExecution>) => Planned[],
): Promise<void> {
  const byLine = new Map<string, MutantRecord[]>();
  for (const m of ctx.job.mutants) {
    const key = `${m.file}:${m.line}`;
    byLine.set(key, [...(byLine.get(key) ?? []), m]);
  }
  const chosen: MutantRecord[] = [];
  const used = new Set<string>();
  for (const r of ctx.job.reserve ?? []) {
    const key = `${r.file}:${r.line}`;
    const own = byLine.get(key);
    if (stats.escalationsLeft <= 0 || used.has(key)) {
      continue;
    }
    // PE-14: a line with no other candidate has nothing uncaught, so its last resort runs.
    if (own === undefined && !isLastResort(r)) {
      continue;
    }
    if ((own ?? []).every((m) => CAUGHT.has(out.get(m.id)?.status ?? ""))) {
      used.add(key);
      chosen.push(r);
      stats.escalationsLeft--;
    }
  }
  if (chosen.length === 0) {
    return;
  }
  const into = new Map<string, MutantExecution>();
  const planned = planFor(chosen, into);
  run.deps.logger.event("phase.done", { phase: "escalate", mutants: planned.length });
  let validated = false;
  let why: DropWhy = "time";
  if (!run.deadline.signal.aborted) {
    // The escalation wave has a canary of its own: its runs come after every pool canary.
    const scratch: JobStats = { ...stats, incomplete: false, dropWhy: "time" };
    validated = await runMutantsPy(run, ctx, planned, into, scratch, 1);
    why = scratch.dropWhy ?? "time";
  }
  let dropped = 0;
  const byId = new Map(planned.map((p) => [p.mutant.id, p]));
  for (const r of chosen) {
    const e = into.get(r.id);
    const p = byId.get(r.id);
    if (e !== undefined && e.status !== "not-run" && (validated || e.status === "uncovered")) {
      out.set(r.id, { ...e, escalated: true });
    } else if (p !== undefined) {
      // The reason names the cause: out of time, or no line of the wave could take a canary.
      const reason = why === "no-site" ? NO_CANARY_SITE : "deadline";
      const stopped = execution(run, p, notRun(reason), e?.durationMs ?? 0, false);
      out.set(r.id, { ...stopped, escalated: true });
      dropped += 1;
    }
  }
  if (dropped > 0) {
    // P4-D15 unknowns from the extra round (droppedWhy in the report): one candidate per line, so the breaks and the lines are the same count.
    stats.dropped = [...(stats.dropped ?? []), { breaks: dropped, lines: dropped, why }];
  }
}

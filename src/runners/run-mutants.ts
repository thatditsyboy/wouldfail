/**
 * Selection, canaries, the mutant pool and kill confirmation for one package (02 §2.6-§2.8,
 * R-PM1, R-PM2, M-08, premortem M1, M6, m1).
 */
import { isLastResort, type MutantRecord, UNCONFIRMED_KILL } from "../core/mutant-types.ts";
import type { Classified, MutantExecution } from "../core/run-types.ts";
import { mutantTimeoutMs } from "../exec/limits.ts";
import { runQueue } from "../exec/pool.ts";
import { TERM_GRACE_MS } from "../exec/supervisor.ts";
import type { Sandbox } from "../sandbox/space.ts";
import { selectFor, testIdMapper } from "./baseline.ts";
import {
  assignPartners,
  CANARY_TIME_HINT,
  canaryCount,
  canaryShortfallMessage,
  canaryTimeoutMessage,
  drawStarted,
  interleave,
  partnerShortfallMessage,
  poolCanaryCount,
  shufflePool,
  waveCanaryCount,
} from "./canary-placement.ts";
import { mutatedBytes, type ProbePlanResult, planProbes } from "./js-package.ts";
import {
  execution,
  isPlainTimeout,
  notRun,
  type Planned,
  runAttempt,
  runMutantOnce,
} from "./run-attempt.ts";
import { type BaselineOutcome, runBaseline, runCmdBaseline } from "./run-baseline.ts";
import {
  type Canary,
  type CanaryResult,
  failedKinds,
  planCanaries,
  poolCarriers,
  runCanary,
} from "./run-canaries.ts";
import {
  ExecutionStop,
  INTERRUPTED,
  type Job,
  type JobStats,
  noteBaseline,
  type Run,
  stop,
} from "./run-context.ts";
import { concurrentStartup, fastestFile } from "./startup.ts";

function uncovered(reason: "no-related-tests" | "not-reached"): MutantExecution {
  return {
    status: "uncovered",
    statusReason: reason,
    killedBy: null,
    failureMessage: null,
    tests: [],
    coveringTests: [],
    coveringTestsTruncated: false,
    failingTests: null,
    failingTestsComplete: null,
    durationMs: 0,
  };
}

/** Selection and timeout per mutant; unreached ones are decided here (02 §2.8 rows 5, 6). */
function planMutants(
  run: Run,
  mutants: readonly MutantRecord[],
  plan: ProbePlanResult,
  base: BaselineOutcome,
  out: Map<string, MutantExecution>,
  concurrentStartupMs: number | null = null,
): Planned[] {
  const files = [
    ...base.results.tests.map((t) => t.file),
    ...base.results.fileErrors.map((e) => e.file),
  ];
  const candidates = [...new Set(files)].sort();
  const s0 = run.space.sandboxes[0] as Sandbox;
  const relative = (abs: string) =>
    abs.startsWith(`${s0.dir}/`) ? abs.slice(s0.dir.length + 1) : abs;
  const context = {
    candidates,
    interference: base.interference,
    relative,
    idOf: testIdMapper(base.results.tests),
  };
  const durations = base.results.fileDurations;
  const totalFileMs = [...durations.values()].reduce((a, b) => a + b, 0);
  const planned: Planned[] = [];
  for (const mutant of mutants) {
    const site = plan.siteOf.get(mutant.id);
    if (candidates.length === 0) {
      out.set(mutant.id, uncovered("no-related-tests"));
      continue;
    }
    const selection =
      site === undefined
        ? { tests: candidates, coveringTests: [] }
        : selectFor(site, base.hits, context);
    if (selection.tests.length === 0) {
      out.set(mutant.id, uncovered("not-reached"));
      continue;
    }
    const selectedFileMs = selection.tests.reduce((sum, f) => sum + (durations.get(f) ?? 0), 0);
    const timeoutMs = mutantTimeoutMs({
      baselineWallMs: base.wallMs,
      totalFileMs,
      baselineWorkers: run.baselineWorkers,
      selectedFileMs,
      factor: run.input.settings.timeoutFactor,
      minTimeoutSec: run.input.settings.minTimeoutSec,
      concurrentStartupMs,
    });
    planned.push({ mutant, selection, timeoutMs });
  }
  return planned;
}

interface Confirmation {
  readonly planned: Planned;
  readonly first: Classified;
}

/** One unit of queue work: a mutant's first run or a canary. */
type Task =
  | { readonly kind: "first"; readonly p: Planned }
  | { readonly kind: "canary"; readonly canary: Canary };

/** What every attempt of one job shares. */
export interface JobRun {
  readonly run: Run;
  readonly job: Job;
  readonly plan: ProbePlanResult;
  readonly baselinePassed: ReadonlySet<string>;
  readonly out: Map<string, MutantExecution>;
  readonly stats: JobStats;
  /**
   * A run's forecast duration from measured times (the concurrent startup, P4-D9, and each
   * file's faster baseline duration), capped at its T. The canary reserve plans with it; without
   * it the reserve plans with T. The timeouts themselves always stay T.
   */
  readonly forecast?: (p: Planned) => number;
}

async function attempt(j: JobRun, p: Planned, sandbox: Sandbox, timeoutMs: number) {
  const file = j.plan.files.get(p.mutant.file);
  if (file === undefined) {
    return null;
  }
  const bytes = mutatedBytes(file, p.mutant, j.run.env.load);
  return runMutantOnce(j.run, j.job, sandbox, file, bytes, p, timeoutMs, j.baselinePassed);
}

function record(j: JobRun, p: Planned, c: Classified, ms: number, timedOutTwice: boolean): void {
  j.out.set(p.mutant.id, execution(j.run, p, c, ms, timedOutTwice));
}

/** A queue signal that also stops once a canary has failed for sure (the run is WF-E312). */
function queueSignal(run: Run): AbortController {
  const local = new AbortController();
  const deadline = run.deadline.signal;
  if (deadline.aborted) {
    local.abort();
  } else {
    deadline.addEventListener("abort", () => local.abort(), { once: true });
  }
  return local;
}

/** What a job's pools share (PE-43): every canary that ran, the serial work, who started. */
interface Pools {
  readonly ran: Array<{ canary: Canary; result: CanaryResult | null }>;
  readonly serial: Confirmation[];
  /** Mutants whose first run began, in start order: partners for serial and end canaries. */
  readonly started: Planned[];
  /** Canaries planned in the pools and the end wave; one that never ran counts as missing. */
  canaries: number;
  /** Partners owed (PE-43), and how many of them never ran. */
  owed: number;
  owedUnrun: number;
  readonly local: AbortController;
}

/**
 * The mutants of one job or escalation wave (02 §2.7), in pools guarded by canaries (P3-W1,
 * P4-D11, P4-D14, P4-D17, PE-43). The first pool is the part of the dispatch order the forecast
 * says will fit; if time is left once it has drained, the rest run once more as a further pool
 * with its own partners and its own poolCanaryCount (PE-43 further pool, PE-44; never for an escalation
 * wave), and what still does not fit is not-run/budget. So over both pools the pool canaries are
 * never fewer than one pool of all those mutants would have had, and each pool keeps its own
 * last-quarter pair. The end wave runs once, after the last
 * pool, and its time is held from the start; then the serial phase and the verdict.
 */
export async function runMutants(
  j: JobRun,
  planned: readonly Planned[],
  minCanaries: number,
): Promise<boolean> {
  const optional = minCanaries < 2;
  const ends = Math.min(2, j.run.space.sandboxes.length);
  const st: Pools = {
    ran: [],
    serial: [],
    started: [],
    canaries: 0,
    owed: 0,
    owedUnrun: 0,
    local: queueSignal(j.run),
  };
  const poolCount = optional ? waveCanaryCount : poolCanaryCount;
  const first = fittingPrefix(j, planned, poolCount, ends);
  if (first === 0) {
    return nothingFits(j, planned, optional, poolCount(planned.length) + ends);
  }
  await runPool(j, st, planned.slice(0, first), poolCount(first), ends, optional);
  let done = first;
  if (!optional && done < planned.length && !st.local.signal.aborted) {
    const rest = planned.slice(done);
    // Its own poolCanaryCount(k), never a top-up (Phase 3 watchdog, PE-44): with one canary its
    // first three quarters would be canary-free, and a test that saw the drain could fake kills.
    const k = fittingPrefix(j, rest, poolCanaryCount, ends);
    if (k > 0) {
      await runPool(j, st, rest.slice(0, k), poolCanaryCount(k), ends, false);
      done += k;
    }
  }
  for (const p of planned.slice(done)) {
    j.stats.incomplete = true;
    record(j, p, notRun("budget"), 0, false);
  }
  if (!st.local.signal.aborted) {
    await endWave(j, st, planned, ends, optional);
  } else {
    // P4-D17: an end canary the deadline kept from running never ran. Count it as planned, so the
    // serial phase finds it missing: WF-E307, or the escalation wave is dropped, never a score.
    st.canaries += ends;
    endWaveEvent(j, optional, null);
  }
  return serialPhase(j, planned, st, optional);
}

/** No mutant fits with its canaries: nothing can be measured (PE-43 final, 2). */
function nothingFits(
  j: JobRun,
  planned: readonly Planned[],
  optional: boolean,
  canaries: number,
): boolean {
  for (const p of planned) {
    j.stats.incomplete = true;
    record(j, p, notRun("budget"), 0, false);
  }
  if (optional) {
    // A dropped escalation wave: its canaries never ran, so they are not counted.
    j.stats.dropWhy = "time";
    return false;
  }
  j.stats.canaries.count += canaries;
  return stop(
    "WF-E307",
    canaryShortfallMessage(0, canaries),
    "raise `budget` in wouldfail.config.json, or narrow the change",
    "repo",
  );
}

/**
 * PE-43 final: the longest prefix of `list` the forecast says will fit, with `countFor(k)` pool
 * canaries over W workers, the end wave held from the start, and the kill grace. 0 when not even
 * one mutant fits.
 */
function fittingPrefix(
  j: JobRun,
  list: readonly Planned[],
  countFor: (k: number) => number,
  ends: number,
): number {
  const cost = (p: Planned) => Math.min(p.timeoutMs, j.forecast?.(p) ?? p.timeoutMs);
  const workers = Math.max(1, j.run.space.sandboxes.length);
  const remaining = j.run.input.deadline - j.run.deps.monotonic();
  const costs = list.map(cost);
  for (let k = list.length; k > 0; k--) {
    const head = costs.slice(0, k);
    const longest = Math.max(...head);
    const work = head.reduce((a, b) => a + b, 0) + countFor(k) * longest;
    const needed = work / workers + (ends > 0 ? longest : 0) + TERM_GRACE_MS;
    if (needed <= remaining) {
      return k;
    }
  }
  return 0;
}

/**
 * One pool (PE-43): `count` canaries, each with a partner mutant of this pool drawn by CSPRNG,
 * the partners owed from the start (the reserve holds their time and never refuses them), and
 * the whole pool in a CSPRNG order (`shufflePool`).
 */
async function runPool(
  j: JobRun,
  st: Pools,
  pool: readonly Planned[],
  count: number,
  ends: number,
  wave: boolean,
): Promise<void> {
  // --debug only (test/harness/canary-count.ts): which rule sized this pool, over how many
  // breaks, in which package. Never in a report, the public surface or --verbose output.
  if (j.run.deps.logger.verbosity === "debug") {
    j.run.deps.logger.event("phase.done", {
      phase: "canary-pool",
      package: j.job.pkg,
      mutants: pool.length,
      wave,
    });
  }
  const carriers = poolCarriers(j.run, j.job, j.plan, pool);
  const partners = assignPartners(j.run, pool, count, carriers);
  const canaries = planCanaries(j.run, j.job, j.plan, pool, partners);
  if (canaries.length < count) {
    // PE-45: a pool runs only with every canary it asked for, so the odds in SECURITY.md hold;
    // one short is not measured, never a score. An escalation wave is held to its own count
    // too: its kills join the score, so a short wave would weaken the same odds.
    return stop(
      "WF-E307",
      `only ${canaries.length} of the ${count} canaries a pool of ${pool.length} mutants needs could be placed, so the mutant results cannot be trusted`,
      "this is a wouldfail bug: please report it with the output of --debug",
      "internal",
    );
  }
  const byId = new Map(pool.map((p) => [p.mutant.id, p]));
  const owed = new Set(canaries.map((c) => c.planned.mutant.id));
  const reserve = canaryReserve(
    j,
    canaries,
    ends,
    [...owed].map((id) => byId.get(id) as Planned),
  );
  const order: Task[] = shufflePool(
    j.run,
    pool,
    canaries,
    (c: Canary) => byId.get(c.planned.mutant.id) as Planned,
  ).map(
    (slot): Task =>
      slot.kind === "item"
        ? { kind: "first", p: slot.item }
        : { kind: "canary", canary: slot.canary },
  );
  const results = await runQueue<Task, void>(
    order,
    { workers: j.run.space.sandboxes.length, signal: st.local.signal },
    async (task, worker) => {
      const sandbox = j.run.space.sandboxes[worker] as Sandbox;
      if (task.kind === "canary") {
        return poolCanary(j, st, reserve, sandbox, task.canary);
      }
      return poolMutant(j, st, reserve, sandbox, task.p, owed.has(task.p.mutant.id));
    },
  );
  for (const { item, result } of results) {
    if (result.kind === "not-started" && item.kind !== "canary") {
      j.stats.incomplete = true;
      record(j, item.p, notRun(item.kind === "first" ? "budget" : "aborted"), 0, false);
    }
  }
  const startedIds = new Set(st.started.map((p) => p.mutant.id));
  st.owed += owed.size;
  st.owedUnrun += [...owed].filter((id) => !startedIds.has(id)).length;
  st.canaries += canaries.length;
}

async function poolCanary(
  j: JobRun,
  st: Pools,
  reserve: ReturnType<typeof canaryReserve>,
  sandbox: Sandbox,
  canary: Canary,
): Promise<void> {
  reserve.started();
  const result = await runCanary(j.run, j.job, sandbox, canary, j.baselinePassed);
  if (result.classified.status === "not-run") {
    // Stopped by the deadline: it did not run, which is not the same as failing.
    return;
  }
  st.ran.push({ canary, result });
  if (result.suspicious) {
    // Its M-08 re-run at 2T comes after the queue: hold that time back too.
    reserve.rerun(canary.planned);
  }
  if (!result.passed && !result.suspicious) {
    st.local.abort();
  }
}

async function poolMutant(
  j: JobRun,
  st: Pools,
  reserve: ReturnType<typeof canaryReserve>,
  sandbox: Sandbox,
  p: Planned,
  owed: boolean,
): Promise<void> {
  if (owed) {
    // PE-43: a canary shows this mutant's list, so it always runs; its time was held.
    reserve.partnerStarted(p);
  } else if (!reserve.allows(reserve.cost(p))) {
    // n1: the canaries and partners still to come need this time more than one more mutant.
    j.stats.incomplete = true;
    return record(j, p, notRun("budget"), 0, false);
  }
  const first = await attempt(j, p, sandbox, p.timeoutMs);
  if (first === null) {
    return record(j, p, notRun("syntax", "invalid"), 0, false);
  }
  if (first.classified.status !== "not-run") {
    st.started.push(p);
  }
  record(j, p, first.classified, first.observation.durationMs, false);
  if (isPlainTimeout(first.classified)) {
    const event = { phase: "timeout", mutant: p.mutant.id, timeoutMs: p.timeoutMs };
    j.run.deps.logger.event("phase.done", event);
  }
  const context = {
    startedDirty: false,
    output: first.observation.output,
    contention: first.observation.contention === true,
  };
  if (j.run.deps.classifier.needsConfirmation(first.classified, context)) {
    st.serial.push({ planned: p, first: first.classified });
    // Its serial confirmation comes after the queue: hold that time back too.
    reserve.rerun(p);
  }
}

/** The job's end wave (P4-D17), after its last pool; partners from mutants that started. */
/**
 * --debug only (test/harness/canary-count.ts): one per queue, the end canaries it planned, or null
 * when the run was stopped before its end wave. Never in a report or --verbose output.
 */
function endWaveEvent(j: JobRun, wave: boolean, canaries: number | null): void {
  if (j.run.deps.logger.verbosity === "debug") {
    j.run.deps.logger.event("phase.done", {
      phase: "canary-end",
      package: j.job.pkg,
      wave,
      canaries,
    });
  }
}

async function endWave(
  j: JobRun,
  st: Pools,
  planned: readonly Planned[],
  ends: number,
  wave: boolean,
): Promise<void> {
  const partners = Array.from({ length: ends }, () => drawStarted(j.run, st.started)).filter(
    (p): p is Planned => p !== null,
  );
  const end = planCanaries(j.run, j.job, j.plan, planned, partners);
  endWaveEvent(j, wave, ends);
  st.canaries += ends;
  st.ran.push(...(await endCanaries(j, end)));
}

/**
 * Ruling P4-D17: the pool's end canaries run once the pool has fully drained, two at once in two
 * sandboxes (one with a single worker). As the last queue task an end canary could start while
 * W-1 mutants were still running, so a test honest only until some moment could fake kills on
 * those after it (Phase 3 watchdog). One canary alone would be recognisable (no other run is
 * live); two at once look like the pool. One the deadline stops never ran: `serialPhase` counts
 * it as missing (WF-E307, or the escalation wave is dropped).
 */
async function endCanaries(
  j: JobRun,
  end: readonly Canary[],
): Promise<Array<{ canary: Canary; result: CanaryResult }>> {
  const results = await Promise.all(
    end.map(async (canary, i) => ({
      canary,
      result: await runCanary(
        j.run,
        j.job,
        j.run.space.sandboxes[i] as Sandbox,
        canary,
        j.baselinePassed,
      ),
    })),
  );
  return results.filter(({ result }) => result.classified.status !== "not-run");
}

/**
 * Review delta n1: deadline time held back for the canaries that have not started, so the late
 * ones still run. A mutant starts only if, after its own run, enough time is left for every
 * remaining canary (in waves of W), every re-run already owed (the M-08 re-run of a suspicious
 * canary, the serial confirmation of a suspicious kill, both after the queue), the fresh canaries
 * those serial runs bring (P4-D11), and the kill grace. Times are forecasts from measured run times (`JobRun.forecast`), not the worst-case T:
 * with T, one slow baseline sample inflated every forecast, the reserve refused every mutant, and
 * a healthy repo ended as WF-E307 with most of its budget unspent. A forecast that is too low
 * only lets the real deadline stop a canary, which leaves the run unvalidated (WF-E307), never
 * scored.
 */
export function canaryReserve(
  j: JobRun,
  canaries: readonly Canary[],
  alone = 0,
  partners: readonly Planned[] = [],
) {
  const cost = (p: Planned) => Math.min(p.timeoutMs, j.forecast?.(p) ?? p.timeoutMs);
  // `alone` of `canaries` (the pool's end canaries, P4-D17) run together after the queue, as one
  // wave of their own, never `started()` inside it: their time is held until the queue ends.
  // `canaries` are the pool canaries; `alone` the end wave after the last pool (P4-D17), held
  // whole from the start as one wave of its own. Owed partners (PE-43) are held until they start.
  let left = canaries.length;
  let partnerTime = partners.reduce((sum, p) => sum + cost(p), 0);
  let owed = 0;
  let serial = 0;
  const longest = Math.max(0, ...canaries.map((c) => cost(c.planned)));
  const workers = Math.max(1, j.run.space.sandboxes.length);
  return {
    cost,
    started: () => {
      left = Math.max(0, left - 1);
    },
    /** An owed partner began its run: its held time is released (PE-43). */
    partnerStarted: (p: Planned) => {
      partnerTime = Math.max(0, partnerTime - cost(p));
    },
    /** A re-run of `p` that will run after the queue (its 2T timeout is a cap, not a forecast). */
    rerun: (p: Planned) => {
      owed += 2 * cost(p);
      serial += 1;
    },
    allows: (costMs: number) => {
      if (left === 0 && alone === 0 && owed === 0 && partnerTime === 0) {
        return true;
      }
      const remaining = j.run.input.deadline - j.run.deps.monotonic();
      // P4-D11, P4-D14: k serial runs bring canaryCount(k) fresh canaries and the phase's own
      // end canary; the pool's own end canaries run as one wave after the queue (`alone`).
      const freshCanaries = serial === 0 ? 0 : (canaryCount(serial) + 1) * longest;
      const needed =
        Math.ceil(left / workers) * longest +
        (alone > 0 ? longest : 0) +
        partnerTime / workers +
        owed +
        freshCanaries +
        TERM_GRACE_MS;
      return remaining - costMs >= needed;
    },
  };
}

type SerialSlot =
  | { readonly kind: "confirm"; readonly c: Confirmation }
  | { readonly kind: "rerun"; readonly canary: Canary }
  | { readonly kind: "fresh"; readonly canary: Canary };

/**
 * Ruling P4-D11: after the pool, every serial run (the M-08 re-run of a suspicious canary, the
 * confirmation of a suspicious kill) runs in one phase guarded like the pool. The canary re-runs
 * are mixed in among the confirmations at CSPRNG positions, never first as a block; for k serial
 * runs, `canaryCount(k)` fresh canaries are placed by `interleave` over the whole phase (one in
 * its last quarter), and the phase ends with its own end canary (P4-D14). With no serial run
 * there is no phase and nothing extra runs; the pool's end canary, the last task of the queue,
 * is the only run an honest project pays for, per pool and per escalation wave.
 *
 * Then the verdict: any canary that ran and did not pass is WF-E312; one the deadline kept from
 * running leaves the run unvalidated, WF-E307, never a score (review delta n1). An escalation
 * wave (`optional`) returns false instead, and its results are dropped by the caller.
 */
async function serialPhase(
  j: JobRun,
  planned: readonly Planned[],
  st: Pools,
  optional: boolean,
): Promise<boolean> {
  const { ran, serial: confirmations } = st;
  const firm = ran.flatMap(({ result }) => (result !== null && !result.suspicious ? [result] : []));
  const reruns = ran.flatMap(({ canary, result }) =>
    result !== null && result.suspicious ? [canary] : [],
  );
  const phase = serialSlots(j, planned, st.started, reruns, confirmations);
  const done: CanaryResult[] = [...firm];
  let unrun = 0;
  const sandbox = j.run.space.sandboxes[0] as Sandbox;
  for (const slot of phase) {
    if (slot.kind === "confirm") {
      await confirmOne(j, sandbox, slot.c);
      continue;
    }
    const result = await serialCanary(j, sandbox, slot.canary, slot.kind === "rerun");
    if (result === null || result.classified.status === "not-run") {
      unrun += 1;
      continue;
    }
    done.push(result);
  }
  if (j.run.control.signal.aborted) {
    throw new ExecutionStop(INTERRUPTED);
  }
  // A pool or end canary the deadline stopped before it ran never reached `ran`.
  const neverRan = st.canaries - ran.filter((r) => r.result !== null).length;
  return canaryVerdict(j, done, neverRan + unrun, st, optional);
}

/**
 * The verdict of a job's canaries: any that ran and really failed is WF-E312; then canaries that
 * only timed out (P4-D18), canaries the deadline kept from running (n1) and owed partners that
 * never ran (PE-43) leave the run unvalidated, WF-E307, never a score. An escalation wave
 * (`optional`) returns false instead, and its results are dropped by the caller.
 */
export function canaryVerdict(
  j: JobRun,
  done: readonly CanaryResult[],
  missing: number,
  st: Pools,
  optional: boolean,
): boolean {
  const passed = done.filter((r) => r.passed).length;
  // P4-D18: a canary whose settled run (T, then 2T) only timed out says the machine was too slow,
  // not that the tests react: WF-E307. Any real failure (assertion, error, crash, capped
  // timeout) wins and is WF-E312.
  const timedOut = done.filter((r) => !r.passed && isPlainTimeout(r.classified)).length;
  j.stats.canaries.passed += passed;
  if (passed + timedOut < done.length) {
    j.stats.canaries.count += done.length;
    return stop(
      "WF-E312",
      `tests react to the mutation harness or are nondeterministic (${passed} of ${done.length} canaries passed; ${failedKinds(done)})`,
      "remove tests that inspect source text, file hashes or mtimes, count their runs, or change behaviour between runs",
      "repo",
    );
  }
  if (missing === 0 && timedOut === 0 && st.owedUnrun === 0) {
    j.stats.canaries.count += done.length;
    // WF-W220: only text canaries whose results are kept count; a dropped wave's never do.
    j.stats.textCanaries.kept += done.filter((r) => r.kind === "text").length;
    return true;
  }
  if (optional) {
    // The escalation wave was extra: its results are dropped to not-run/deadline by the caller,
    // which records why for WF-W210. `count` counts canaries that finished with an answer, so the
    // wave's canaries that never ran or only timed out stay out of it; a wave canary that ran
    // and failed was WF-E312 above, before any drop.
    j.stats.canaries.count += done.length - timedOut;
    j.stats.dropWhy = timedOut > 0 ? "canary" : "time";
    return false;
  }
  j.stats.canaries.count += done.length + missing;
  if (timedOut > 0) {
    return stop(
      "WF-E307",
      canaryTimeoutMessage(passed, timedOut, missing),
      CANARY_TIME_HINT,
      "repo",
    );
  }
  return missing === 0
    ? stop(
        "WF-E307",
        partnerShortfallMessage(st.owed, st.owedUnrun),
        "raise `budget` in wouldfail.config.json, or narrow the change",
        "repo",
      )
    : stop(
        "WF-E307",
        canaryShortfallMessage(done.length, missing),
        "raise `budget` in wouldfail.config.json, or narrow the change",
        "repo",
      );
}

/**
 * One canary of the serial phase. A re-run (a pool canary that was suspicious) runs at 2T. A fresh
 * canary runs at T and, when suspicious (a plain timeout, a crash, a contention message), gets its
 * one M-08 re-run at 2T here, in worker 0 (P4-D8, as Python does): its settled run is that re-run,
 * so "timed out" always means at T and again at 2T (P4-D18). Null when the deadline stopped it.
 */
async function serialCanary(
  j: JobRun,
  sandbox: Sandbox,
  canary: Canary,
  rerun: boolean,
): Promise<CanaryResult | null> {
  const T = canary.planned.timeoutMs;
  const at = (timeoutMs: number) =>
    j.run.deadline.signal.aborted
      ? null
      : runCanary(j.run, j.job, sandbox, canary, j.baselinePassed, timeoutMs);
  const first = await at(rerun ? 2 * T : T);
  if (rerun || first === null || !first.suspicious) {
    return first;
  }
  return at(2 * T);
}

/**
 * The serial phase's order (P4-D11, P4-D14): re-runs among confirmations, fresh canaries over
 * all, and the phase's end canary last. Empty when there is no serial run.
 */
function serialSlots(
  j: JobRun,
  planned: readonly Planned[],
  started: readonly Planned[],
  reruns: readonly Canary[],
  confirmations: readonly Confirmation[],
): SerialSlot[] {
  const ordered = [...confirmations].sort((a, b) =>
    a.planned.mutant.id < b.planned.mutant.id ? -1 : 1,
  );
  const k = reruns.length + ordered.length;
  if (k === 0) {
    return [];
  }
  // PE-43: fresh canaries run the lists of mutants that started; by now no new list appears.
  const partners = Array.from({ length: canaryCount(k) + 1 }, () =>
    drawStarted(j.run, started),
  ).filter((p): p is Planned => p !== null);
  const fresh = planCanaries(j.run, j.job, j.plan, planned, partners);
  // --debug only (tests read it): how many fresh canaries this serial phase planned, its end one
  // included. Never in a report, the public surface or --verbose output.
  if (j.run.deps.logger.verbosity === "debug") {
    j.run.deps.logger.event("phase.done", { phase: "serial-canaries", planned: fresh.length });
  }
  const end = fresh.length > canaryCount(k) ? (fresh.pop() as Canary) : null;
  const mixed = interleave(j.run, ordered, reruns).map(
    (slot): SerialSlot =>
      slot.kind === "item"
        ? { kind: "confirm", c: slot.item }
        : { kind: "rerun", canary: slot.canary },
  );
  return interleave(j.run, mixed, fresh, end).map(
    (slot): SerialSlot =>
      slot.kind === "item" ? slot.item : { kind: "fresh", canary: slot.canary },
  );
}

/** One serial confirmation of a suspicious kill (PR-3A-11, P4-D8): a re-run at 2T in s0. */
async function confirmOne(j: JobRun, sandbox: Sandbox, c: Confirmation): Promise<void> {
  const { planned: p, first } = c;
  const again = j.run.deadline.signal.aborted
    ? null
    : await attempt(j, p, sandbox, p.timeoutMs * 2);
  if (again === null || again.classified.status === "not-run") {
    // P4-D15: the kill stays unknown; scoring decides the verdict both ways (never dropped).
    j.stats.incomplete = true;
    record(j, p, notRun(UNCONFIRMED_KILL), again?.observation.durationMs ?? 0, false);
    return;
  }
  const decided = j.run.deps.classifier.confirmKill(first, again.classified);
  const timedOut = isPlainTimeout(first);
  j.run.deps.logger.event("phase.done", {
    phase: timedOut ? "confirm-timeout" : "confirm-kill",
    mutant: p.mutant.id,
    first: first.statusReason ?? first.status,
    rerun: again.classified.status,
    timeoutMs: p.timeoutMs * 2,
  });
  const twice = timedOut && decided.status === "timeout";
  record(j, p, decided, again.observation.durationMs, twice);
}

const CAUGHT = new Set(["killed", "timeout"]);

/**
 * PR-3A-12: when every selected mutant of a changed line is caught and the line has another
 * valid candidate, that candidate runs too: once per line, in priority order, within the
 * remaining `maxMutants` and the global deadline. One the deadline stops is reported as
 * `not-run/deadline` with `escalated: true` (PLAN §3.6.19); the score and WF-E307 leave it out.
 */
export async function escalate(
  j: JobRun,
  planFor: (records: readonly MutantRecord[], out: Map<string, MutantExecution>) => Planned[],
): Promise<void> {
  const byLine = new Map<string, MutantRecord[]>();
  for (const m of j.job.mutants) {
    const key = `${m.file}:${m.line}`;
    byLine.set(key, [...(byLine.get(key) ?? []), m]);
  }
  const chosen: MutantRecord[] = [];
  const used = new Set<string>();
  for (const r of j.job.reserve ?? []) {
    const key = `${r.file}:${r.line}`;
    const own = byLine.get(key);
    if (j.stats.escalationsLeft <= 0 || used.has(key)) {
      continue;
    }
    // PE-14: a line with no other candidate has nothing uncaught, so its last resort runs.
    if (own === undefined && !isLastResort(r)) {
      continue;
    }
    if ((own ?? []).every((m) => CAUGHT.has(j.out.get(m.id)?.status ?? ""))) {
      used.add(key);
      chosen.push(r);
      j.stats.escalationsLeft--;
    }
  }
  if (chosen.length === 0) {
    return;
  }
  const out = new Map<string, MutantExecution>();
  const planned = planFor(chosen, out);
  let validated = false;
  let why: "time" | "canary" | "no-site" = "time";
  if (!j.run.deadline.signal.aborted) {
    const scratch: JobStats = { ...j.stats, incomplete: false, dropWhy: "time" };
    validated = await runMutants({ ...j, out, stats: scratch }, planned, 1);
    why = scratch.dropWhy ?? "time";
  }
  let dropped = 0;
  // PLAN §3.6.19: an escalation the deadline stopped is reported, not dropped: `not-run`,
  // reason `deadline`, `escalated: true`, outside the score and the WF-E307 share.
  const byId = new Map(planned.map((p) => [p.mutant.id, p]));
  for (const r of chosen) {
    const e = out.get(r.id);
    const p = byId.get(r.id);
    if (e !== undefined && e.status !== "not-run" && (validated || e.status === "uncovered")) {
      j.out.set(r.id, { ...e, escalated: true });
    } else if (p !== undefined) {
      const stopped = execution(j.run, p, notRun("deadline"), e?.durationMs ?? 0, false);
      j.out.set(r.id, { ...stopped, escalated: true });
      dropped += 1;
    }
  }
  if (dropped > 0) {
    // The dropped breaks are P4-D15 unknowns (WF-E307 when they could change the outcome,
    // WF-W210 otherwise); this records how many and why, for that wording.
    // One candidate per line, so the breaks and the lines are the same count.
    j.stats.dropped = [...(j.stats.dropped ?? []), { breaks: dropped, lines: dropped, why }];
  }
}

/** `--cmd` (FR-26): no selection and no probe; every mutant runs the command. */
async function runCmdJob(
  run: Run,
  job: Job,
  plan: ProbePlanResult,
  out: Map<string, MutantExecution>,
  stats: JobStats,
): Promise<void> {
  const base = await runCmdBaseline(run, job);
  stats.baselineRuns = Math.max(stats.baselineRuns, base.runs);
  stats.baselineMs += base.wallMs * base.runs;
  noteBaseline(run, base.wallMs, job.mutants.length);
  const timeoutMs = mutantTimeoutMs({
    baselineWallMs: base.wallMs,
    totalFileMs: 0,
    baselineWorkers: 1,
    selectedFileMs: 0,
    factor: run.input.settings.timeoutFactor,
    minTimeoutSec: run.input.settings.minTimeoutSec,
  });
  const selection = { tests: [], coveringTests: [] };
  const planFor = (records: readonly MutantRecord[]) =>
    records.map((mutant) => ({ mutant, selection, timeoutMs }));
  const planned = planFor(job.mutants);
  const none = new Set<string>();
  const j: JobRun = { run, job, plan, baselinePassed: none, out, stats };
  await runMutants(j, planned, 2);
  await escalate(j, planFor);
}

/**
 * P4-D9: W runs at once of the fastest baseline file that passed, on the unmutated code, with the
 * argv and env of a mutant run; their median wall time less that file's duration is the startup.
 */
function startupJs(j: JobRun, base: BaselineOutcome, any: Planned): Promise<number | null> {
  const passing = new Set(
    base.results.tests.filter((t) => t.outcome === "passed").map((t) => t.file),
  );
  const durations = new Map([...base.results.fileDurations].filter(([f]) => passing.has(f)));
  const fastest = fastestFile(durations, (f) => f);
  if (fastest === null) {
    return Promise.resolve(null);
  }
  const probe: Planned = {
    mutant: any.mutant,
    selection: { tests: [fastest.file], coveringTests: [] },
    timeoutMs: any.timeoutMs,
  };
  return concurrentStartup(j.run, base.wallMs, fastest.ms, async (worker, timeoutMs) => {
    const sandbox = j.run.space.sandboxes[worker] as Sandbox;
    const a = await runAttempt(j.run, j.job, sandbox, [], probe, timeoutMs, j.baselinePassed);
    return a.observation.aborted ? null : a.observation.durationMs;
  });
}

/** A run's forecast: the measured startup plus each selected file's fastest baseline time. */
export function forecastFor(base: BaselineOutcome, startupMs: number): (p: Planned) => number {
  return (p) =>
    Math.round(
      startupMs + p.selection.tests.reduce((sum, f) => sum + (base.fastestFileMs.get(f) ?? 0), 0),
    );
}

/** Baseline, selection, canaries, mutants, confirmations and escalations for one package. */
export async function runJob(
  run: Run,
  job: Job,
  out: Map<string, MutantExecution>,
  stats: JobStats,
): Promise<void> {
  const s0 = run.space.sandboxes[0] as Sandbox;
  // Escalation candidates get probe sites too, so their selection is as precise (PR-3A-12).
  // The writer's seeded bytes: after a run the disk holds that run's padded bytes (P4-D16).
  const plan = planProbes(
    [...job.mutants, ...(job.reserve ?? [])],
    (path) => s0.writer?.original(path) ?? run.deps.fs.readFile(`${s0.dir}/${path}`),
  );
  if (job.cmd !== null) {
    return runCmdJob(run, job, plan, out, stats);
  }
  const base = await runBaseline(run, job, plan);
  stats.baselineRuns = Math.max(stats.baselineRuns, base.runs);
  stats.tests += base.results.tests.length;
  stats.interference.push(...base.interference);
  stats.baselineMs += base.wallMs;
  const passedIds = base.results.tests.filter((t) => t.outcome === "passed").map((t) => t.id);
  const baselinePassed = new Set(passedIds);
  const first = planMutants(run, job.mutants, plan, base, out);
  noteBaseline(run, base.wallMs, first.length);
  if (first.length === 0) {
    return;
  }
  const measuring: JobRun = { run, job, plan, baselinePassed, out, stats };
  // P4-D9: the timeouts use startup as measured with every worker starting at once.
  const startup = await startupJs(measuring, base, first[0] as Planned);
  const planned =
    startup === null ? first : planMutants(run, job.mutants, plan, base, out, startup);
  const j: JobRun =
    startup === null ? measuring : { ...measuring, forecast: forecastFor(base, startup) };
  await runMutants(j, planned, 2);
  await escalate(j, (records, into) => planMutants(run, records, plan, base, into, startup));
}

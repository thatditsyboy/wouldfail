/**
 * Numbers that bound execution (02 §2.7, FR-23, FR-25, SEC-30, SEC-35, premortem m3).
 */

/** SEC-30: no per-mutant timeout is longer than this. */
export const TIMEOUT_CEILING_MS = 120_000;
/** SEC-30: the baseline's own cap (WF-E317). */
export const BASELINE_CAP_MS = 10 * 60_000;
/** SEC-35. */
export const MAX_CONCURRENCY = 8;
/**
 * Memory per worker for `auto` concurrency. 02 §2.7 says 1.5 GiB, but a tree may use 2 GiB
 * before the sampler kills it, so W × 1.5 GiB can over-commit (premortem m3): 2 GiB is used.
 */
export const MEMORY_PER_WORKER = 2 * 1024 ** 3;

export interface TimeoutInput {
  /** Wall time of the fused baseline run, ms. */
  readonly baselineWallMs: number;
  /** Σ of every baseline test file's duration, ms. */
  readonly totalFileMs: number;
  /** Workers the baseline runner used. */
  readonly baselineWorkers: number;
  /** Σ of the baseline durations of this mutant's selected files, ms. */
  readonly selectedFileMs: number;
  /** Config `timeoutFactor` (1-20). */
  readonly factor: number;
  /** Config `minTimeout`, seconds (1-120). */
  readonly minTimeoutSec: number;
  /**
   * P4-D9: the median startup of the first W worker starts run at once after the baseline, ms, or
   * null when it was not measured (one worker, `--cmd`, or the deadline stopped it).
   */
  readonly concurrentStartupMs?: number | null;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * `startup = clamp(max(baselineWall − Σ fileDurations / effectiveWorkers, concurrent), 0.5 s, 30 s)`.
 * The serial figure is one start on a quiet pool; the concurrent one (P4-D9) is what a start costs
 * with W of them at once, which is how mutants run. The larger one is used.
 */
export function startupMs(
  input: Pick<
    TimeoutInput,
    "baselineWallMs" | "totalFileMs" | "baselineWorkers" | "concurrentStartupMs"
  >,
): number {
  const workers = Math.max(1, input.baselineWorkers);
  const serial = input.baselineWallMs - input.totalFileMs / workers;
  return clamp(Math.max(serial, input.concurrentStartupMs ?? 0), 500, 30_000);
}

/** The median of `values` (the mean of the middle two for an even count); null when empty. */
export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) {
    return null;
  }
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * `T = min(120 s, max(minTimeout, startup + factor × Σ selected durations))` (FR-23 as amended by
 * DX-1, PLAN §3.6.31, with startup measured under pool concurrency, P4-D9). Runner startup is paid
 * once per run, not once per unit of test time, so the factor scales only the tests. A plain first
 * timeout is confirmed by one serial re-run at 2T before it counts (PR-3A-11 as amended by P4-D8),
 * so a slow honest run is never a kill on one sample.
 */
export function mutantTimeoutMs(input: TimeoutInput): number {
  const scaled = startupMs(input) + input.factor * input.selectedFileMs;
  return Math.round(Math.min(TIMEOUT_CEILING_MS, Math.max(input.minTimeoutSec * 1000, scaled)));
}

/**
 * Workers for `concurrency: auto`: `max(1, CPUs − 1)`, at most 8, at most one per 2 GiB of free
 * memory (m3), at least 1, never more than CPUs. A number is clamped to the same bounds except
 * the memory one, which only `auto` applies.
 */
export function resolveConcurrency(
  setting: number | "auto",
  host: { readonly cpus: number; readonly freeMemory: number },
): number {
  const cpus = Math.max(1, Math.floor(host.cpus));
  if (setting !== "auto") {
    return clamp(Math.floor(setting), 1, MAX_CONCURRENCY);
  }
  const byMemory = Math.floor(host.freeMemory / MEMORY_PER_WORKER);
  return clamp(Math.min(cpus - 1, MAX_CONCURRENCY, byMemory, cpus), 1, MAX_CONCURRENCY);
}

/** The global deadline per context (FR-24): CLI 300 s, hook 120 s, Action its input. */
export function budgetMs(context: "cli" | "hook" | "action", configured: number | null): number {
  if (configured !== null) {
    return configured * 1000;
  }
  return context === "hook" ? 120_000 : 300_000;
}

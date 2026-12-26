/**
 * Runner startup under pool concurrency (P4-D9, amending PLAN §3.6.31). The baseline measures one
 * start on a quiet machine, but mutants run W at a time, and a start that shares the CPUs with
 * W − 1 others can take several times as long. After the baseline, each worker runs the fastest
 * baseline test file once, all W at the same moment, on the unmutated code. Their median wall
 * time, less that file's own baseline duration, is the startup the mutant timeout uses (with the
 * serial figure as a floor, `startupMs`).
 */
import { median, TIMEOUT_CEILING_MS } from "../exec/limits.ts";
import { runPool } from "../exec/pool.ts";
import type { Run } from "./run-context.ts";

/** One worker start: its wall time, or null when the deadline stopped it. */
export type StartOnce = (worker: number, timeoutMs: number) => Promise<number | null>;

/**
 * The file whose tests the calibration runs: the one with the smallest summed baseline duration
 * among `durations` (test or file id → ms), grouped by `fileOf`. Ties go to the first name.
 */
export function fastestFile(
  durations: ReadonlyMap<string, number>,
  fileOf: (id: string) => string,
): { readonly file: string; readonly ms: number } | null {
  const sums = new Map<string, number>();
  for (const [id, ms] of durations) {
    const file = fileOf(id);
    sums.set(file, (sums.get(file) ?? 0) + ms);
  }
  let best: { file: string; ms: number } | null = null;
  for (const [file, ms] of [...sums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (best === null || ms < best.ms) {
      best = { file, ms };
    }
  }
  return best;
}

/**
 * W starts at once, one per worker; the median wall time less `fileMs`. Null with one worker (the
 * baseline's own start already is the pool's), or when any start did not finish (the deadline).
 */
export async function concurrentStartup(
  run: Run,
  baselineWallMs: number,
  fileMs: number,
  start: StartOnce,
): Promise<number | null> {
  const workers = run.space.sandboxes.length;
  if (workers < 2 || run.deadline.signal.aborted) {
    return null;
  }
  // Generous: this run only measures, and a slow one is exactly what it is here to see.
  const timeoutMs = Math.min(TIMEOUT_CEILING_MS, Math.max(10_000, 4 * baselineWallMs));
  const results = await runPool(
    Array.from({ length: workers }, (_, i) => i),
    { workers, signal: run.deadline.signal },
    (_item, worker) => start(worker, timeoutMs),
  );
  const walls = results.flatMap((r) => (r.kind === "done" && r.value !== null ? [r.value] : []));
  const middle = walls.length === workers ? median(walls) : null;
  const startup = middle === null ? null : Math.max(0, Math.round(middle - fileMs));
  run.deps.logger.event("phase.done", {
    phase: "startup-concurrent",
    workers,
    walls: walls.map((w) => Math.round(w)).join(","),
    startupMs: startup,
  });
  return startup;
}

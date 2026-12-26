/**
 * The worker pool (02 §2.7): W workers, each owning one sandbox, take items in dispatch order.
 * One global deadline (FR-24) covers everything: items not started when it passes are `budget`;
 * running items see the abort signal and end themselves (`aborted`).
 */

export type PoolResult<R> =
  | { readonly kind: "done"; readonly value: R }
  | { readonly kind: "not-started" };

export interface PoolOptions {
  readonly workers: number;
  /** Aborted when the global deadline passes or the run is interrupted. */
  readonly signal: AbortSignal;
}

/**
 * Runs `work` over `items` with at most `workers` in flight. `work` gets the worker index (its
 * sandbox) and the shared signal. Results are in item order. A worker whose `work` throws stops
 * the pool: the error is rethrown after every running item settled.
 */
export async function runPool<T, R>(
  items: readonly T[],
  options: PoolOptions,
  work: (item: T, worker: number, signal: AbortSignal) => Promise<R>,
): Promise<PoolResult<R>[]> {
  const results: PoolResult<R>[] = items.map(() => ({ kind: "not-started" }));
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async (index: number) => {
    while (failure === null && !options.signal.aborted) {
      const at = next++;
      const item = items[at];
      if (at >= items.length || item === undefined) {
        return;
      }
      try {
        results[at] = { kind: "done", value: await work(item, index, options.signal) };
      } catch (error: unknown) {
        failure ??= { error };
        return;
      }
    }
  };
  const count = Math.max(1, Math.min(options.workers, items.length));
  await Promise.all(Array.from({ length: count }, (_, i) => worker(i)));
  if (failure !== null) {
    throw (failure as { error: unknown }).error;
  }
  return results;
}

/** An AbortController that aborts itself at `deadlineMs` (monotonic) or when `parent` aborts. */
export function deadlineController(
  remainingMs: number,
  parent?: AbortSignal,
): { readonly signal: AbortSignal; readonly expired: () => boolean; readonly dispose: () => void } {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(
    () => {
      expired = true;
      controller.abort(new Error("deadline"));
    },
    Math.max(0, remainingMs),
  );
  timer.unref();
  const onParent = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", onParent, { once: true });
  if (parent?.aborted) {
    onParent();
  }
  return {
    signal: controller.signal,
    expired: () => expired,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParent);
    },
  };
}

/** One item a {@link runQueue} worker may add while it runs: front of the queue or the back. */
export type Enqueue<T> = (item: T, where?: "front" | "back") => void;

/**
 * As {@link runPool}, but `work` may add items while the pool runs (PR-3A-11: a timeout's
 * confirmation re-run joins the queue at the front, so it runs on the next free worker in
 * parallel with the remaining mutants). Idle workers wait while any item is in flight, since it
 * may still add work. Results are per item, in the order items were added.
 */
export async function runQueue<T, R>(
  initial: readonly T[],
  options: PoolOptions,
  work: (item: T, worker: number, signal: AbortSignal, enqueue: Enqueue<T>) => Promise<R>,
): Promise<Array<{ readonly item: T; readonly result: PoolResult<R> }>> {
  const entries: Array<{ item: T; result: PoolResult<R> }> = [];
  const pending: number[] = [];
  const add: Enqueue<T> = (item, where = "back") => {
    entries.push({ item, result: { kind: "not-started" } });
    const index = entries.length - 1;
    if (where === "front") {
      pending.unshift(index);
    } else {
      pending.push(index);
    }
    wake();
  };
  let waiters: Array<() => void> = [];
  const wake = () => {
    const now = waiters;
    waiters = [];
    for (const resolve of now) {
      resolve();
    }
  };
  for (const item of initial) {
    add(item);
  }
  let inFlight = 0;
  let failure: { error: unknown } | null = null;
  const onAbort = () => wake();
  options.signal.addEventListener("abort", onAbort, { once: true });
  const worker = async (index: number) => {
    while (failure === null && !options.signal.aborted) {
      const at = pending.shift();
      if (at === undefined) {
        if (inFlight === 0) {
          return;
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
        continue;
      }
      const entry = entries[at] as { item: T; result: PoolResult<R> };
      inFlight++;
      try {
        entry.result = { kind: "done", value: await work(entry.item, index, options.signal, add) };
      } catch (error: unknown) {
        failure ??= { error };
      } finally {
        inFlight--;
        wake();
      }
    }
  };
  const count = Math.max(1, options.workers);
  try {
    await Promise.all(Array.from({ length: count }, (_, i) => worker(i)));
  } finally {
    options.signal.removeEventListener("abort", onAbort);
  }
  if (failure !== null) {
    throw (failure as { error: unknown }).error;
  }
  return entries;
}

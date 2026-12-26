export interface RetryOptions {
  readonly baseMs: number;
  readonly maxMs: number;
  readonly maxAttempts: number;
}

/** Delay before retry number `attempt` (0-based), or null when no retry is left. */
export function nextDelay(attempt: number, options: RetryOptions): number | null {
  if (attempt >= options.maxAttempts) {
    return null;
  }
  const raw = options.baseMs * 2 ** attempt;
  if (raw > options.maxMs) {
    return options.maxMs;
  }
  return raw;
}

/** Whether a failed request with this HTTP status should be retried. */
export function shouldRetry(status: number, aborted: boolean): boolean {
  return status >= 500 && !aborted;
}

/** The longest a caller waits over `attempts` retries. */
export function totalWait(attempts: number, options: RetryOptions): number {
  let total = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    total += nextDelay(attempt, options) ?? 0;
  }
  return total;
}

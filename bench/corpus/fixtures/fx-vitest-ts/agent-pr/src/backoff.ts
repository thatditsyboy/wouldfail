export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  maxAttempts: number;
}

export function nextDelay(attempt: number, opts: BackoffOptions): number | null {
  if (attempt >= opts.maxAttempts) return null; // @gt:STRONG
  const raw = opts.baseMs * 2 ** attempt; // @gt:STRONG
  if (raw > opts.maxMs) return opts.maxMs; // @gt:EQUIV
  return raw; // @gt:STRONG
}

export function jitter(delayMs: number, rand: () => number = Math.random): number {
  const spread = delayMs * 0.2; // @gt:UNCOVERED:untested-function
  return delayMs - spread + rand() * spread * 2; // @gt:UNCOVERED:untested-function
}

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

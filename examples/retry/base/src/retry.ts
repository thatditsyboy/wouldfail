/** Delay before retry number `attempt` (0-based): doubles from `baseMs`. */
export function nextDelay(attempt: number, baseMs: number): number {
  return baseMs * 2 ** attempt;
}

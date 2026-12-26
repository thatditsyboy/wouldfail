export function remainingQuota(used: number, limit: number): number {
  if (used >= limit) return 0; // @gt:WEAK:mocked
  return limit - used; // @gt:WEAK:mocked
}

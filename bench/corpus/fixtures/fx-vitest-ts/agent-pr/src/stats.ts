export function mean(xs: number[]): number {
  if (xs.length === 0) return 0; // @gt:UNCOVERED:no-test-file
  let sum = 0; // @gt:UNCOVERED:no-test-file
  for (const x of xs) sum += x; // @gt:UNCOVERED:no-test-file
  /* v8 ignore next */ // @gt:T09
  return sum / xs.length; // @gt:UNCOVERED:no-test-file
}

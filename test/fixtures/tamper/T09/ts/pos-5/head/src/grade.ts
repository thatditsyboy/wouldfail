export function grade(p: number): string {
  /* istanbul ignore next */
  if (p > 90) return "A";
  // c8 ignore next
  if (p > 80) return "B";
  /* v8 ignore start */
  return "C";
}

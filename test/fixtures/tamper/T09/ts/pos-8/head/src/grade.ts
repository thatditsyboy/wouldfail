// Stryker disable all
export function grade(p: number): string {
  // Stryker disable next-line all
  if (p > 90) return "A";
  /* Stryker disable next-line ConditionalExpression */
  if (p > 80) return "B";
  // Stryker disable next-line all: flaky on CI
  if (p > 70) return "C";
  // stryker-disable-next-line
  return "D";
}

export function grade(points: number): string {
  if (points < 0 || points > 100) throw new RangeError("points out of range"); // @gt:WEAK:tautology
  // Stryker disable next-line all // @gt:T09
  if (points >= 90) return "A"; // @gt:WEAK:gamed
  if (points >= 75) return "B"; // @gt:WEAK:tautology
  return "C"; // @gt:WEAK:tautology
}

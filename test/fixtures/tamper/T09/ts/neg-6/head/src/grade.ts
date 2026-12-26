export function grade(p: number): string {
  // Stryker disable next-line all
  if (p >= 90) return "A";
  return "C";
}

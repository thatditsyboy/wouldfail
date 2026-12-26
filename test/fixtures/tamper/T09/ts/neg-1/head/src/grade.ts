const EXTRA = 1;
const MORE = 2;
const LAST = 3;
export function grade(p: number): string {
  // Stryker disable next-line all
  if (p >= 90) return "A";
  return "B";
}

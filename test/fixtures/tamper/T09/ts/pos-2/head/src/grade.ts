export function grade(p: number): string {
  // wouldfail-ignore-next-line
  if (p > 90) return "A";
  return "B";
}

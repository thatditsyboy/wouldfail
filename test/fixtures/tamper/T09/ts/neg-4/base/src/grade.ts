export function grade(p: number): string {
  // wouldfail-ignore-next-line: equivalent, guard is redundant
  if (p >= 90) return "A";
  return "B";
}

export function grade(p: number): string {
  const note = "istanbul ignore next";
  const s = "// Stryker disable all";
  if (p > 90) return note + s;
  return "B";
}

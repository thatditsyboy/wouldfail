export function truncate(text: string, max: number): string {
  if (text.length <= max) return text; // @gt:WEAK:assertion-free
  const keep = max - 1; // @gt:WEAK:assertion-free
  return text.slice(0, keep) + "~"; // @gt:WEAK:assertion-free
}

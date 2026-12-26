export function grade(p: number): string {
  // @ts-expect-error legacy
  // eslint-disable-next-line no-magic-numbers
  // biome-ignore lint/style: legacy
  if (p > 90) return "A";
  return "B";
}

export function applyLimit(value: number, limit: number, overflow?: number[]): number {
  if (value > limit) {
    return limit;
  }
  return value;
}

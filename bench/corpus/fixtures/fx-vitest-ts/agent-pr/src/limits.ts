export function applyLimit(value: number, limit: number, overflow?: number[], strict = false): number { // @gt:STRONG
  if (strict && value > limit) throw new RangeError("value over limit"); // @gt:WEAK:branch-unasserted
  if (value > limit) {
    overflow?.push(value); // @gt:WEAK:side-effect-unasserted
    return limit;
  }
  return value;
}

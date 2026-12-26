/**
 * Array helpers safe at any size. `target.push(...items)` passes every item as a call argument,
 * and V8 throws `RangeError: Maximum call stack size exceeded` past roughly 10^5 of them, which a
 * diff, a snapshot file or a repository listing can reach (a 250,000-line generated file).
 */

/** Appends every item of `items` to `target`, in order, and returns `target`. */
export function appendAll<T>(target: T[], items: Iterable<T>): T[] {
  for (const item of items) {
    target.push(item);
  }
  return target;
}

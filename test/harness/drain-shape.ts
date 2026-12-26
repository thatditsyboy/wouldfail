/**
 * P4-D17 drain shape for a recorded run list: `[start, end, pristine]` per test run. After the
 * pool, the last three runs by start are the drain pair and the end canary, all three pristine.
 * Pool canaries may come after the last mutant (the pool places them at random), so the pair is
 * checked against every earlier run, mutants and pool canaries alike. With `canaries` (the
 * report's planned count), the pristine runs after the baseline must number exactly that, so a
 * missing pool canary still shows. Baseline runs are the pristine runs that end before the first
 * mutant starts. Returns what is wrong, or null.
 */
export type RecordedRun = readonly [start: number, end: number, pristine: boolean];

export function drainShapeProblem(runs: readonly RecordedRun[], canaries?: number): string | null {
  if (runs.length < 3) {
    return `only ${runs.length} runs recorded`;
  }
  const sorted = [...runs].sort((x, y) => x[0] - y[0]);
  const [a, b, end] = sorted.slice(-3) as [RecordedRun, RecordedRun, RecordedRun];
  if (!(a[2] && b[2] && end[2])) {
    return "the last three runs are not all pristine";
  }
  const before = Math.max(...sorted.slice(0, -3).map((r) => r[1]));
  if (a[0] < before || b[0] < before) {
    return "a drain canary started before an earlier run ended";
  }
  if (Math.max(a[0], b[0]) >= Math.min(a[1], b[1])) {
    return "the two drain canaries did not overlap";
  }
  if (end[0] < Math.max(a[1], b[1])) {
    return "the end canary started before both drain canaries ended";
  }
  if (canaries !== undefined) {
    const firstMutant = Math.min(...sorted.filter((r) => !r[2]).map((r) => r[0]));
    const baseline = sorted.filter((r) => r[2] && r[1] <= firstMutant).length;
    const pristine = sorted.filter((r) => r[2]).length - baseline;
    if (baseline < 2) {
      return `${baseline} baseline runs before the first mutant, expected at least 2`;
    }
    if (pristine !== canaries) {
      return `${pristine} canary runs recorded, the report planned ${canaries}`;
    }
  }
  return null;
}

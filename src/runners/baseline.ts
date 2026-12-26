/**
 * Baseline judgement and test selection, pure (02 §2.6 as amended by R10, R11, R-PM7).
 *
 * Run 1 is the fused instrumented run, run 2 one pristine run of the same tests.
 * - A test that fails in both runs: red baseline (WF-E306).
 * - Failures only in run 1 that a second instrumented run reproduces: probe interference, a
 *   warning; those files keep running for every site of the package with no attribution.
 * - Any other disagreement, including a different test set: flaky (WF-E314).
 */
import type { ParsedResults, TestResult } from "../core/run-types.ts";

export type BaselineVerdict =
  | { readonly kind: "green" }
  | { readonly kind: "red"; readonly failing: readonly string[] }
  | { readonly kind: "flaky"; readonly tests: readonly string[] }
  | { readonly kind: "check-interference"; readonly failing: readonly string[] };

/** Failing ids of a run: failed tests and files that failed to load (`<file>::<load>`). */
export function failingIds(results: ParsedResults): string[] {
  return [
    ...results.tests.filter((t) => t.outcome === "failed").map((t) => t.id),
    ...results.fileErrors.map((e) => `${e.file}::<load>`),
  ].sort();
}

function testSet(results: ParsedResults): string[] {
  return [
    ...new Set([
      ...results.tests.map((t) => t.id),
      ...results.fileErrors.map((e) => `${e.file}::<load>`),
    ]),
  ].sort();
}

/** Compares run 1 (instrumented) with run 2 (pristine, or null under `--no-strict-baseline`). */
export function judgeBaseline(run1: ParsedResults, run2: ParsedResults | null): BaselineVerdict {
  const failing1 = failingIds(run1);
  if (run2 === null) {
    return failing1.length > 0 ? { kind: "red", failing: failing1 } : { kind: "green" };
  }
  const failing2 = failingIds(run2);
  const both = failing1.filter((id) => failing2.includes(id));
  if (both.length > 0) {
    return { kind: "red", failing: both };
  }
  const set1 = testSet(run1);
  const set2 = testSet(run2);
  const sameSet = set1.length === set2.length && set1.every((id, i) => id === set2[i]);
  if (failing2.length > 0 || !sameSet) {
    const differing = new Set([...failing1, ...failing2]);
    if (!sameSet) {
      for (const id of set1) {
        if (!set2.includes(id)) {
          differing.add(id);
        }
      }
      for (const id of set2) {
        if (!set1.includes(id)) {
          differing.add(id);
        }
      }
    }
    return { kind: "flaky", tests: [...differing].sort() };
  }
  return failing1.length > 0
    ? { kind: "check-interference", failing: failing1 }
    : { kind: "green" };
}

/** The check after a third, instrumented run: the same failures again means interference. */
export function judgeInterference(
  failing: readonly string[],
  run3: ParsedResults,
): BaselineVerdict | { readonly kind: "interference"; readonly files: readonly string[] } {
  const again = failingIds(run3);
  const same = again.length === failing.length && again.every((id, i) => id === failing[i]);
  if (!same) {
    return { kind: "flaky", tests: [...new Set([...failing, ...again])].sort() };
  }
  const files = [...new Set(failing.map((id) => id.slice(0, id.indexOf("::"))))].sort();
  return { kind: "interference", files };
}

/** One probe hit as the header writes it. */
export interface Hit {
  readonly k: number;
  /** Absolute test file path, or null (no attribution available). */
  readonly f: string | null;
  /** Test name as the runner reported it, or null (module-level code). */
  readonly t: string | null;
}

/** Parses the NDJSON hits file; malformed lines are dropped. */
export function parseHits(text: string): Hit[] {
  const out: Hit[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.length > 64 * 1024) {
      continue;
    }
    try {
      const value = JSON.parse(line) as { k?: unknown; f?: unknown; t?: unknown };
      if (typeof value.k === "number" && Number.isInteger(value.k)) {
        out.push({
          k: value.k,
          f: typeof value.f === "string" ? value.f : null,
          t: typeof value.t === "string" ? value.t : null,
        });
      }
    } catch {
      // A line a test wrote over is not a hit.
    }
  }
  return out;
}

export interface Selection {
  /** Test files, sorted. Empty → `uncovered/not-reached`. */
  readonly tests: readonly string[];
  /** Covering test ids, sorted (attribution is best effort). */
  readonly coveringTests: readonly string[];
}

/**
 * Selection for one site: the test files whose hits include it. A hit with no file selects every
 * candidate file; files with probe interference are selected for every site, with no names.
 */
export function selectFor(
  site: number,
  hits: readonly Hit[],
  context: {
    readonly candidates: readonly string[];
    readonly interference: readonly string[];
    readonly relative: (abs: string) => string;
    /** Maps a (file, runner test name) pair to the canonical id, or null. */
    readonly idOf: (file: string, name: string) => string | null;
  },
): Selection {
  const files = new Set<string>(context.interference);
  const covering = new Set<string>();
  for (const hit of hits) {
    if (hit.k !== site) {
      continue;
    }
    if (hit.f === null) {
      for (const file of context.candidates) {
        files.add(file);
      }
      continue;
    }
    const file = context.relative(hit.f);
    if (!context.candidates.includes(file)) {
      continue;
    }
    files.add(file);
    if (hit.t !== null && !context.interference.includes(file)) {
      const id = context.idOf(file, hit.t);
      if (id !== null) {
        covering.add(id);
      }
    }
  }
  return { tests: [...files].sort(), coveringTests: [...covering].sort() };
}

/**
 * Maps a runner's name for a test to the canonical id: vitest reports the suite chain joined by
 * " > " (the id's own form); jest's `currentTestName` joins it with spaces.
 */
export function testIdMapper(
  tests: readonly TestResult[],
): (file: string, name: string) => string | null {
  const byFile = new Map<string, TestResult[]>();
  for (const test of tests) {
    const list = byFile.get(test.file) ?? [];
    list.push(test);
    byFile.set(test.file, list);
  }
  return (file, name) => {
    const list = byFile.get(file) ?? [];
    const exact = list.find((t) => t.id === `${file}::${name}`);
    if (exact !== undefined) {
      return exact.id;
    }
    const spaced = list.find(
      (t) =>
        t.id
          .slice(file.length + 2)
          .split(" > ")
          .join(" ") === name,
    );
    return spaced?.id ?? null;
  };
}

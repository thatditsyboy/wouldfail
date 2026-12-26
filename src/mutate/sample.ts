/**
 * Line-first sampling (PLAN §3.6.3, replacing 02 §2.4.3 step 4; FR-12, TC-MUT-084..088).
 *
 * 0. Above the SEC-34 line cap, candidate lines are kept round-robin per file (P2-W2).
 * 1. Forced fingerprints (the hook's previous survivors) are taken first and count toward the
 *    cap, at most one per line and at most half the cap (M2).
 * 2. Round 1 gives every changed mutant line one mutant: its highest-priority candidate, ties
 *    broken by H(seed, fingerprint). Lines are taken round-robin across files; files are ordered
 *    by H(seed, path), not by path (coordinator ruling OQ-03), so padding the change with
 *    earlier-sorting file names cannot push a file out of the sample. Within a file lines are
 *    ordered by H(seed, "file:line"), so when lines exceed the cap the chosen lines are a seeded
 *    sample and every file still gets one while the cap allows.
 * 3. Only after every line has one mutant does round 2 add second mutants, again round-robin,
 *    and so on up to `maxMutantsPerLine`.
 * Candidates are validated lazily as they are picked; an invalid one is recorded and the line's
 * next candidate is tried. The result is independent of the input order.
 */
import { compareHashes, seededHash } from "../core/hash.ts";
import { comparePaths } from "../core/paths.ts";

export interface SampleItem {
  readonly file: string;
  readonly line: number;
  /** Operator priority rank, 0 = highest. */
  readonly priority: number;
  readonly fingerprint: string;
}

export interface SampleInput<T extends SampleItem> {
  readonly items: readonly T[];
  /** PE-14: candidates that are never selected, only offered in `reserve`. */
  readonly lastResort?: readonly T[];
  readonly seed: number;
  readonly cap: number;
  readonly perLine: number;
  readonly forced: ReadonlySet<string>;
  /** SEC-34 candidate-line cap (P2-W2); no cap when absent. */
  readonly lineCap?: number;
  /** Lazy validity check; an invalid item is never selected. */
  readonly isValid: (item: T) => boolean;
}

export interface SampleResult<T extends SampleItem> {
  /** Selected items in dispatch order. */
  readonly selected: readonly T[];
  /** Items found invalid while selecting. */
  readonly invalid: readonly T[];
  /** Lines with a valid candidate (`total`) and lines with a selected mutant (`mutated`). */
  readonly lines: { readonly mutated: number; readonly total: number };
  /** Files with a valid candidate but no selected mutant, sorted by path (OQ-03). */
  readonly notSampled: readonly string[];
  /** Files with a valid candidate (`total`) and files with a selected mutant (`sampled`). */
  readonly files: { readonly sampled: number; readonly total: number };
  /**
   * Per file, the lines with a valid candidate that got no selected mutant, ascending (Phase 2
   * review M5: a reviewer can see which lines the seed left out). Files without such lines are
   * absent.
   */
  readonly unsampledLines: ReadonlyMap<string, readonly number[]>;
  /**
   * PR-3A-12: for each line that got a mutant, its next valid candidate in the line's own order,
   * when the cap left room for one, else its last-resort candidate (PE-14). A line whose only
   * candidate is a last resort is listed too. Candidates found invalid here are not reported.
   */
  readonly reserve: readonly T[];
}

interface Line<T> {
  readonly file: string;
  readonly key: string;
  readonly queue: T[];
  count: number;
  allInvalid: boolean;
}

function byFile<T extends SampleItem>(items: readonly T[], seed: number): Line<T>[][] {
  const files = new Map<string, Map<number, T[]>>();
  for (const item of items) {
    const lines = files.get(item.file) ?? new Map<number, T[]>();
    files.set(item.file, lines);
    lines.set(item.line, [...(lines.get(item.line) ?? []), item]);
  }
  const hashOf = new Map<string, bigint>();
  const h = (key: string) => {
    let value = hashOf.get(key);
    if (value === undefined) {
      value = seededHash(seed, key);
      hashOf.set(key, value);
    }
    return value;
  };
  return [...files.keys()]
    .sort((a, b) => compareHashes(h(a), h(b)) || comparePaths(a, b))
    .map((file) =>
      [...(files.get(file) ?? new Map<number, T[]>()).entries()]
        .map(([line, queue]) => ({
          file,
          key: `${file}:${line}`,
          queue: queue.sort(
            (a, b) =>
              a.priority - b.priority ||
              compareHashes(h(a.fingerprint), h(b.fingerprint)) ||
              comparePaths(a.fingerprint, b.fingerprint),
          ),
          count: 0,
          allInvalid: true,
        }))
        .sort((a, b) => compareHashes(h(a.key), h(b.key)) || comparePaths(a.key, b.key)),
    );
}

/**
 * SEC-34 as amended by P2-W2: above `lineCap` candidate lines, lines are kept round-robin over
 * the files in their seeded order, so every file keeps about `lineCap / files` lines and blank,
 * comment or candidate-free padding never consumes the cap. Lines in `keep` (forced) stay.
 */
function capLines<T>(files: Line<T>[][], lineCap: number, keep: ReadonlySet<string>): Line<T>[][] {
  const total = files.reduce((n, lines) => n + lines.length, 0);
  if (total <= lineCap) {
    return files;
  }
  const kept = files.map((lines) => lines.filter((l) => keep.has(l.key)));
  let count = kept.reduce((n, lines) => n + lines.length, 0);
  const cursors = files.map(() => 0);
  while (count < lineCap) {
    let progressed = false;
    for (let f = 0; f < files.length && count < lineCap; f++) {
      const lines = files[f] ?? [];
      let i = cursors[f] ?? 0;
      while (i < lines.length && keep.has((lines[i] as Line<T>).key)) {
        i++;
      }
      if (i < lines.length) {
        kept[f]?.push(lines[i] as Line<T>);
        count++;
        progressed = true;
        i++;
      }
      cursors[f] = i;
    }
    if (!progressed) {
      break;
    }
  }
  return kept;
}

/**
 * Forced items (M2, P2-W5): they obey `maxMutantsPerLine`, at most one per line is taken before
 * round 1, and at most half the cap (at least one) is taken that way. The rest of them move to
 * the front of their line's queue, so later rounds still prefer them.
 */
function takeForced<T extends SampleItem>(
  lines: ReadonlyMap<string, Line<T>>,
  forced: ReadonlySet<string>,
  input: SampleInput<T>,
  take: (line: Line<T>, item: T) => boolean,
): void {
  const budget = Math.min(input.cap, Math.max(1, Math.floor(input.cap / 2)));
  let taken = 0;
  for (const line of [...lines.values()].sort((a, b) => comparePaths(a.key, b.key))) {
    const mine = line.queue
      .filter((item) => forced.has(item.fingerprint))
      .sort((a, b) => comparePaths(a.fingerprint, b.fingerprint));
    line.queue.splice(
      0,
      line.queue.length,
      ...mine,
      ...line.queue.filter((i) => !mine.includes(i)),
    );
    for (const item of mine) {
      if (taken >= budget || line.count >= 1 || line.count >= input.perLine) {
        break;
      }
      line.queue.splice(line.queue.indexOf(item), 1);
      if (take(line, item)) {
        taken++;
      }
    }
  }
}

export function sampleLineFirst<T extends SampleItem>(input: SampleInput<T>): SampleResult<T> {
  const selected: T[] = [];
  const invalid: T[] = [];
  const all = byFile(input.items, input.seed);
  const allLines = all.flat();
  const forcedLines = new Set(
    input.items.filter((i) => input.forced.has(i.fingerprint)).map((i) => `${i.file}:${i.line}`),
  );
  const files = capLines(all, input.lineCap ?? Number.POSITIVE_INFINITY, forcedLines);
  const lineMap = new Map(files.flat().map((line) => [line.key, line]));
  const accept = (line: Line<T>, item: T): boolean => {
    if (!input.isValid(item)) {
      invalid.push(item);
      return false;
    }
    selected.push(item);
    line.count++;
    line.allInvalid = false;
    return true;
  };
  takeForced(lineMap, input.forced, input, accept);
  const take = (line: Line<T>): boolean => {
    for (let next = line.queue.shift(); next !== undefined; next = line.queue.shift()) {
      if (accept(line, next)) {
        return true;
      }
    }
    return false;
  };
  for (let round = 1; round <= input.perLine && selected.length < input.cap; round++) {
    runRound(files, round, input.cap, selected, take);
  }
  return { ...summarize(allLines, selected, invalid), reserve: reserveOf(files, selected, input) };
}

/** Tries at most this many queued candidates per line for its escalation candidate. */
const RESERVE_TRIES = 3;

function reserveOf<T extends SampleItem>(
  files: readonly Line<T>[][],
  selected: readonly T[],
  input: SampleInput<T>,
): T[] {
  const reserve: T[] = [];
  if (selected.length >= input.cap) {
    return reserve;
  }
  const last = new Map<string, T[]>();
  for (const item of input.lastResort ?? []) {
    const key = `${item.file}:${item.line}`;
    last.set(key, [...(last.get(key) ?? []), item]);
  }
  const add = (queue: readonly T[]) => {
    const found = queue.slice(0, RESERVE_TRIES).find((item) => input.isValid(item));
    if (found !== undefined) {
      reserve.push(found);
    }
    return found !== undefined;
  };
  for (const line of files.flat()) {
    if (line.count > 0 && !add(line.queue)) {
      add(last.get(line.key) ?? []);
    }
  }
  const ordinary = new Set(input.items.map((item) => `${item.file}:${item.line}`));
  // At most as many as could run, in seeded order, so a huge change does not parse one per line.
  const alone = [...last.keys()]
    .filter((key) => !ordinary.has(key))
    .map((key) => ({ key, hash: seededHash(input.seed, key) }))
    .sort((a, b) => compareHashes(a.hash, b.hash) || comparePaths(a.key, b.key))
    .slice(0, input.cap - selected.length);
  for (const { key } of alone) {
    add(last.get(key) ?? []);
  }
  return reserve;
}

function summarize<T extends SampleItem>(
  all: readonly Line<T>[],
  selected: readonly T[],
  invalid: readonly T[],
): Omit<SampleResult<T>, "reserve"> {
  const mutated = new Set(selected.map((item) => `${item.file}:${item.line}`));
  const dead = (l: Line<T>) => l.allInvalid && l.queue.length === 0 && l.count === 0;
  const live = all.filter((l) => !dead(l));
  const candidateFiles = new Set(live.map((l) => l.file));
  const sampledFiles = new Set(selected.map((item) => item.file));
  const unsampled = new Map<string, number[]>();
  for (const line of live.filter((l) => !mutated.has(l.key))) {
    const at = Number(line.key.slice(line.file.length + 1));
    unsampled.set(line.file, [...(unsampled.get(line.file) ?? []), at]);
  }
  return {
    selected,
    invalid,
    lines: { mutated: mutated.size, total: live.length },
    notSampled: [...candidateFiles].filter((f) => !sampledFiles.has(f)).sort(comparePaths),
    files: { sampled: sampledFiles.size, total: candidateFiles.size },
    unsampledLines: new Map(
      [...unsampled.entries()]
        .sort(([a], [b]) => comparePaths(a, b))
        .map(([file, lines]) => [file, lines.sort((a, b) => a - b)]),
    ),
  };
}

function runRound<T>(
  files: Line<T>[][],
  round: number,
  cap: number,
  selected: readonly T[],
  take: (line: Line<T>) => boolean,
): void {
  const cursors = files.map(() => 0);
  let progressed = true;
  while (progressed && selected.length < cap) {
    progressed = false;
    for (let f = 0; f < files.length && selected.length < cap; f++) {
      const lines = files[f] ?? [];
      let i = cursors[f] ?? 0;
      while (i < lines.length) {
        const line = lines[i] as Line<T>;
        i++;
        if (line.count < round && line.queue.length > 0 && take(line)) {
          progressed = true;
          break;
        }
      }
      cursors[f] = i;
    }
  }
}

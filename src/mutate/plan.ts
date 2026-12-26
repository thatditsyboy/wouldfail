/**
 * The mutant plan for a change (02 §2.4.2 to §2.4.4 with PLAN §3.6.3 and R-QA26): suppression,
 * equivalence, dedupe, line-first sampling with lazy validation, stable ids and display text.
 * Language-neutral: front ends hand in candidates (core/mutant-types.ts).
 */
import { columnOf, type LineIndex, lineIndex, lineOf } from "../core/lines.ts";
import {
  type Candidate,
  type Directive,
  isLastResort,
  type MutantPlan,
  type MutantRecord,
  type MutantStatus,
  OPERATOR_PRIORITY,
  priorityOf,
  type Validity,
} from "../core/mutant-types.ts";
import { comparePaths } from "../core/paths.ts";
import { fingerprints } from "./fingerprint.ts";
import { lineTextFor, snippet } from "./line-text.ts";
import { type SampleItem, sampleLineFirst } from "./sample.ts";

export interface PlanFile {
  readonly path: string;
  /** Decoded source without a BOM. */
  readonly text: string;
  /** 3 when the stored file starts with a UTF-8 BOM, else 0. */
  readonly bomBytes: number;
  readonly candidates: readonly Candidate[];
  readonly directives: readonly Directive[];
  /** Whether the mutated text is still valid source (re-parse or compile). */
  readonly validate: (mutated: string) => Validity;
}

export interface PlanOptions {
  readonly seed: number;
  readonly maxMutants: number;
  readonly maxMutantsPerLine: number;
  /** Config `equivalent` fingerprints (FR-83). */
  readonly equivalents: readonly string[];
  /** Fingerprints to force in first (the hook's previous survivors). */
  readonly forced: readonly string[];
  /** SEC-34 cap on candidate lines (P2-W2). */
  readonly lineCap?: number;
}

/** Longest reason text kept from a suppression comment (02 §2.4.2 step 3). */
export const MAX_REASON = 200;

interface Entry extends SampleItem {
  readonly source: PlanFile;
  readonly index: LineIndex;
  readonly candidate: Candidate;
  /** Canonical (start, end, replacement) after trimming the common prefix and suffix. */
  readonly effect: string;
  status: MutantStatus | null;
  reason: string | null;
  duplicateOf: Entry | null;
}

/** Two candidates give identical files iff their minimal edits are identical. */
function effectOf(text: string, c: Candidate): string {
  const original = text.slice(c.start, c.end);
  let s = 0;
  while (s < original.length && s < c.replacement.length && original[s] === c.replacement[s]) {
    s++;
  }
  let e = 0;
  while (
    e < original.length - s &&
    e < c.replacement.length - s &&
    original[original.length - 1 - e] === c.replacement[c.replacement.length - 1 - e]
  ) {
    e++;
  }
  return `${c.start + s}:${c.end - e}:${c.replacement.slice(s, c.replacement.length - e)}`;
}

function entriesOf(file: PlanFile): Entry[] {
  const index = lineIndex(file.text);
  const prints = fingerprints(file.path, file.candidates);
  return file.candidates.map((candidate, i) => ({
    file: file.path,
    line: lineOf(index, candidate.start),
    priority: isLastResort(candidate) ? OPERATOR_PRIORITY.length : priorityOf(candidate.operator),
    fingerprint: prints[i] ?? "",
    source: file,
    index,
    candidate,
    effect: effectOf(file.text, candidate),
    status: null,
    reason: null,
    duplicateOf: null,
  }));
}

/** Suppression (FR-82, R20), config equivalents (FR-83), the clamp rule, then dedupe (R-QA26). */
function exclude(entries: readonly Entry[], equivalents: ReadonlySet<string>): void {
  for (const entry of entries) {
    const directive = entry.source.directives.find(
      (d) => d.target === entry.line && d.reason !== null,
    );
    if (directive !== undefined && directive.reason !== null) {
      entry.status = "ignored";
      entry.reason = directive.reason.slice(0, MAX_REASON);
    } else if (equivalents.has(entry.fingerprint)) {
      entry.status = "equivalent";
      entry.reason = "config";
    } else if (entry.candidate.equivalent !== null) {
      entry.status = "equivalent";
      entry.reason = entry.candidate.equivalent;
    }
  }
  const kept = new Map<string, Entry>();
  const open = entries
    .filter((e) => e.status === null)
    .sort((a, b) => a.priority - b.priority || comparePaths(a.fingerprint, b.fingerprint));
  for (const entry of open) {
    const key = `${entry.file}\0${entry.effect}`;
    const first = kept.get(key);
    if (first === undefined) {
      kept.set(key, entry);
    } else {
      entry.duplicateOf = first;
    }
  }
}

function mutatedText(entry: Entry): string {
  const { text } = entry.source;
  const c = entry.candidate;
  return `${text.slice(0, c.start)}${c.replacement}${text.slice(c.end)}`;
}

function byteOffset(entry: Entry, offset: number): number {
  return entry.source.bomBytes + Buffer.byteLength(entry.source.text.slice(0, offset), "utf8");
}

function recordOf(entry: Entry, id: string): Omit<MutantRecord, "duplicateOf"> {
  const c = entry.candidate;
  const { index } = entry;
  const endOffset = Math.max(c.start, c.end - 1);
  return {
    id,
    fingerprint: entry.fingerprint,
    file: entry.file,
    function: snippet(c.function),
    line: entry.line,
    column: columnOf(index, c.start),
    endLine: lineOf(index, endOffset),
    endColumn: columnOf(index, endOffset) + (c.end > c.start ? 1 : 0),
    anchor: c.anchor,
    operator: c.operator,
    original: snippet(entry.source.text.slice(c.start, c.end)),
    replacement: snippet(c.replacement),
    lineText: lineTextFor(index, c.start, c.end, c.replacement),
    status: entry.status ?? "not-run",
    statusReason: entry.reason,
    patch:
      c.bytes === undefined
        ? { start: byteOffset(entry, c.start), end: byteOffset(entry, c.end), text: c.replacement }
        : {
            start: c.bytes.start,
            end: c.bytes.end,
            text: c.replacement,
            bytes: c.bytes.replacement,
          },
  };
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function reportOrder(a: MutantRecord, b: MutantRecord): number {
  return (
    comparePaths(a.file, b.file) ||
    a.line - b.line ||
    a.column - b.column ||
    compareText(a.operator, b.operator) ||
    compareText(a.replacement, b.replacement) ||
    compareText(a.fingerprint, b.fingerprint)
  );
}

/** Numbers the reported entries m1…mN in report order and resolves `duplicateOf`. */
function number(reported: readonly Entry[]): { records: MutantRecord[]; ids: Map<Entry, string> } {
  const drafts = reported.map((entry) => ({ entry, record: recordOf(entry, "") }));
  drafts.sort((a, b) =>
    reportOrder({ ...a.record, duplicateOf: null }, { ...b.record, duplicateOf: null }),
  );
  const ids = new Map<Entry, string>(drafts.map((d, i) => [d.entry, `m${i + 1}`]));
  const records = drafts.map(({ entry, record }) => ({
    ...record,
    id: ids.get(entry) ?? "",
    duplicateOf: entry.duplicateOf === null ? null : (ids.get(entry.duplicateOf) ?? null),
  }));
  return { records, ids };
}

export function planMutants(files: readonly PlanFile[], options: PlanOptions): MutantPlan {
  const entries = files.flatMap(entriesOf);
  const equivalents = new Set(options.equivalents);
  exclude(entries, equivalents);
  const identical = new Set<Entry>();
  const open = entries.filter((e) => e.status === null && e.duplicateOf === null);
  const lastResort = open.filter((e) => isLastResort(e.candidate));
  // PE-27a: a change with nothing else to break runs its last resorts as the first wave.
  const onlyLast = lastResort.length === open.length;
  const result = sampleLineFirst({
    items: onlyLast ? lastResort : open.filter((e) => !isLastResort(e.candidate)),
    lastResort: onlyLast ? [] : lastResort,
    seed: options.seed,
    cap: options.maxMutants,
    perLine: options.maxMutantsPerLine,
    forced: new Set(options.forced),
    ...(options.lineCap === undefined ? {} : { lineCap: options.lineCap }),
    isValid: (entry) => {
      const verdict = entry.source.validate(mutatedText(entry));
      if (verdict === "bytecode-identical") {
        identical.add(entry);
      }
      return verdict === true;
    },
  });
  // 02 §2.8 rows 1-2: a syntax error is `invalid`; Python bytecode identity is `equivalent`.
  for (const entry of result.invalid) {
    entry.status = identical.has(entry) ? "equivalent" : "invalid";
    entry.reason = identical.has(entry) ? "bytecode-identical" : "syntax";
  }
  const invalidCount = result.invalid.length - identical.size;
  const chosen = new Set<Entry>(result.selected);
  const reported = entries.filter(
    (e) =>
      chosen.has(e) ||
      (e.status !== null && e.duplicateOf === null) ||
      (e.duplicateOf !== null && chosen.has(e.duplicateOf)),
  );
  for (const entry of reported) {
    if (entry.duplicateOf !== null) {
      entry.status = "equivalent";
      entry.reason = "duplicate";
    }
  }
  const { records, ids } = number(reported);
  const reserve = [...result.reserve]
    .sort((a, b) => a.priority - b.priority || comparePaths(a.fingerprint, b.fingerprint))
    .map((entry, i) => ({
      ...recordOf(entry, `m${records.length + i + 1}`),
      status: "not-run" as const,
      statusReason: null,
      duplicateOf: null,
    }));
  const known = new Set(entries.map((e) => e.fingerprint));
  // Last-resort candidates the sample never saw are not part of its counts.
  const counted = entries.filter((e) => onlyLast || !isLastResort(e.candidate));
  const candidates = counted.filter((e) => e.duplicateOf === null).length;
  return {
    seed: options.seed,
    caps: { maxMutants: options.maxMutants, maxMutantsPerLine: options.maxMutantsPerLine },
    candidates: candidates - countExcluded(counted) - invalidCount,
    sampled: candidates - countExcluded(counted) - invalidCount > result.selected.length,
    linesSampled: result.lines,
    filesSampled: result.files,
    notSampled: result.notSampled,
    unsampledLines: result.unsampledLines,
    staleEquivalents: [...equivalents].filter((f) => !known.has(f)).sort(compareText),
    perFile: perFile(records),
    mutants: records,
    dispatch: result.selected.map((e) => ids.get(e) ?? ""),
    reserve,
  };
}

function countExcluded(entries: readonly Entry[]): number {
  return entries.filter(
    (e) => e.duplicateOf === null && (e.status === "ignored" || e.status === "equivalent"),
  ).length;
}

function perFile(records: readonly MutantRecord[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const record of records) {
    out.set(record.file, (out.get(record.file) ?? 0) + 1);
  }
  return out;
}

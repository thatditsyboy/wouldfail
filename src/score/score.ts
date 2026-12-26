/**
 * Score and verdicts (01 FR-40..44, 02 §2.11, PLAN §3.6.3 as amended by R-PM1 and P4-R2).
 *
 * - caught = killed + timeout; scored = caught + survived + uncovered; score = caught / scored.
 *   `invalid`, `ignored`, `equivalent` and `not-run` are never in the denominator, so duplicates
 *   (R-QA26) and clamp-equivalents, which carry status `equivalent`, never count.
 * - Thresholds compare the exact fraction; the display floors (D3).
 * - Score verdict (FR-42): n = 0 → pass; n < minMutants → warn if anything survived or was
 *   uncovered, else pass; otherwise score < failBelow → fail, < warnBelow → warn, else pass.
 *   Whether n = 0 is an error is decided with the causes (`causes.ts`, R-PM1, OQ-12); without an
 *   error, n = 0 on changed code that runs is `unmeasured` (PE-28), never pass.
 * - Tamper verdict (FR-43): any error → fail, else any warn → warn, else pass.
 * - Per-file floor: a changed source file with scored mutants and none caught; a file with
 *   executed mutants and none scored (R-PM1); a file no selected test reaches (P4-R2). The final
 *   verdict is worst(score, tamper, floor).
 */
import type { MutantStatus } from "../core/mutant-types.ts";
import type { FileFloorSetting, ScoreVerdict, Verdict } from "../core/report-types.ts";

export interface Tally {
  readonly killed: number;
  readonly timeout: number;
  readonly survived: number;
  readonly uncovered: number;
  readonly invalid: number;
  readonly ignored: number;
  readonly equivalent: number;
  readonly notRun: number;
}

export const EMPTY_TALLY: Tally = {
  killed: 0,
  timeout: 0,
  survived: 0,
  uncovered: 0,
  invalid: 0,
  ignored: 0,
  equivalent: 0,
  notRun: 0,
};

const KEY: Readonly<Record<MutantStatus, keyof Tally>> = {
  killed: "killed",
  timeout: "timeout",
  survived: "survived",
  uncovered: "uncovered",
  invalid: "invalid",
  ignored: "ignored",
  equivalent: "equivalent",
  "not-run": "notRun",
};

export function tally(statuses: Iterable<MutantStatus>): Tally {
  const out: Record<keyof Tally, number> = { ...EMPTY_TALLY };
  for (const status of statuses) {
    out[KEY[status]] += 1;
  }
  return out;
}

export const caughtOf = (t: Tally): number => t.killed + t.timeout;
export const scoredOf = (t: Tally): number => t.killed + t.timeout + t.survived + t.uncovered;

/** IEEE-754 caught / scored, or null when nothing was scored (02 §3.1 invariant 2). */
export function scoreOf(t: Tally): number | null {
  const scored = scoredOf(t);
  return scored === 0 ? null : caughtOf(t) / scored;
}

/** ⌊100 × caught / scored⌋ with integer arithmetic, so it never rounds up (D3, TC-SCR-004). */
export function displayPercent(caught: number, scored: number): number {
  return Math.floor((100 * caught) / scored);
}

/** `4/13 (30%)`, fraction first (§7.2), or `n/a`. */
export function formatScore(caught: number, scored: number): string {
  return scored === 0 ? "n/a" : `${caught}/${scored} (${displayPercent(caught, scored)}%)`;
}

export interface Thresholds {
  /** Fractions 0..1. */
  readonly warnBelow: number;
  readonly failBelow: number;
  readonly minMutants: number;
}

/** FR-42. Exact comparison: `caught / scored` is the correctly rounded double of the fraction. */
export function scoreVerdict(t: Tally, thresholds: Thresholds): Verdict {
  const scored = scoredOf(t);
  if (scored === 0) {
    return "pass";
  }
  if (scored < thresholds.minMutants) {
    return t.survived + t.uncovered > 0 ? "warn" : "pass";
  }
  const score = caughtOf(t) / scored;
  if (score < thresholds.failBelow) {
    return "fail";
  }
  return score < thresholds.warnBelow ? "warn" : "pass";
}

const RANK: Readonly<Record<Verdict, number>> = { pass: 0, warn: 1, fail: 2 };

export function worst(...verdicts: readonly Verdict[]): Verdict {
  return verdicts.reduce<Verdict>((a, b) => (RANK[b] > RANK[a] ? b : a), "pass");
}

/**
 * PE-28: nothing was scored although changed code runs. `unmeasured` replaces the score's `pass`;
 * a tamper finding or the file floor still sets the final verdict.
 */
export function finalVerdict(score: ScoreVerdict, tamper: Verdict, floor: Verdict): ScoreVerdict {
  const other = worst(tamper, floor);
  return score === "unmeasured" ? (other === "pass" ? "unmeasured" : other) : worst(score, other);
}

/** FR-43. */
export function tamperVerdict(severities: Iterable<"error" | "warn">): Verdict {
  let out: Verdict = "pass";
  for (const severity of severities) {
    out = worst(out, severity === "error" ? "fail" : "warn");
  }
  return out;
}

/** What the floor needs to know about one changed source file. */
export interface FileMeasure {
  readonly tally: Tally;
  /** Mutants a test process ran for: scored-by-execution plus runtime-`invalid` (R-PM1). */
  readonly executed: number;
  /** No selected test reaches the file (P4-R2), as the selection step reports it. */
  readonly noCoveringTests: boolean;
}

export const FLOOR_REASONS = {
  noCoveringTests: "no covering tests",
  unmeasured: "no mutant in this file could be measured",
} as const;

/** The file-floor reason for one changed source file, or null when no floor applies. */
export function floorReason(file: FileMeasure): string | null {
  const caught = caughtOf(file.tally);
  const scored = scoredOf(file.tally);
  if (caught > 0) {
    return null;
  }
  if (file.noCoveringTests || (scored > 0 && file.tally.uncovered === scored)) {
    return FLOOR_REASONS.noCoveringTests;
  }
  if (scored > 0) {
    return `0/${scored} caught`;
  }
  return file.executed > 0 ? FLOOR_REASONS.unmeasured : null;
}

/** `thresholds.fileFloor` applied to a file: its floor verdict, or null. */
export function fileFloor(
  file: FileMeasure,
  setting: FileFloorSetting,
): { readonly floor: Verdict | null; readonly reason: string | null } {
  const reason = setting === "off" ? null : floorReason(file);
  return reason === null || setting === "off"
    ? { floor: null, reason: null }
    : { floor: setting, reason };
}

/**
 * P4-D15 (replaces P4-D12 and P4-D13): one uncertainty rule for every context.
 *
 * The unknowns are every selected or escalated mutant that did not run (first-wave budget or
 * reserve refusals, stopped confirmations, single escalations and whole dropped waves, waves that
 * never started, later jobs of a monorepo) and every suspicious kill whose confirmation could not
 * run (`not-run/unconfirmed-kill`). PE-59 to PE-61 add every run that gave no
 * usable result and may hide a survivor (`MAY_HIDE_SURVIVOR`). Mutants never selected (sampling,
 * the cap) are not in the report's ran set and are not unknowns.
 *
 * - Pessimistic: every unknown counts as survived.
 * - Optimistic: not-run mutants and unusable runs are left out; unconfirmed and unstable
 *   kills count as killed.
 *
 * The decision the context really makes is compared: the CLI exit under `mode` and `failOn`, the
 * Action gate, the hook's block. Different decisions are WF-E307: the unknowns could change the
 * outcome, so the run did not measure it. `unmeasured` (PE-28) means there was nothing to break, so
 * it can never be the answer while an unknown is left. `executionCauses` already stops such a run
 * (WF-E307 or WF-E321: mutants selected, none scored); here it is WF-E307. The same decision adds
 * the WF-W210 notice with the counts, and the report shows the worse verdict (PE-62): a PASS and a
 * WARN both exit 0 at `failOn: fail`, so a run that is WARN with its unknowns missed must not read
 * PASS. The unknowns are then `survived` in the reported list itself, which keeps score, floor,
 * tamper and every output in step.
 *
 * PS-80: counting unknowns as missed is not always the worse reading. It adds scored breaks, and
 * those can reach `thresholds.minMutants`: 8 of 9 is WARN below a minimum of 10, 8 of 10 is a PASS
 * at it. So the list as it stands (unknowns left out) is a third reading: all three must lead to
 * the same decision, and the unknowns are counted as missed only when that verdict is strictly
 * worse than with them left out. Between lists with the same number of scored breaks, score, floor
 * and timeout share are monotone in the caught count. The 50% not-run rule (WF-E307) stays.
 */
import {
  COUNTED_AS_MISSED,
  isCountedAsMissed,
  NO_CANARY_SITE,
  UNCONFIRMED_KILL,
} from "../core/mutant-types.ts";
import type { ReportMutant, ScoreVerdict, Verdict } from "../core/report-types.ts";
import type { CauseInput } from "../score/causes.ts";

export const isUnconfirmedKill = (m: ReportMutant): boolean =>
  m.status === "not-run" && m.statusReason === UNCONFIRMED_KILL;

/**
 * PE-61: every runtime `invalid` reason is on one of these two lists (a test holds them to the
 * classifier's). Nothing failed or crashed in a run of the first list, so it may hide a survivor;
 * `unstable-kill` was caught once, and its re-run proved nothing.
 */
export const MAY_HIDE_SURVIVOR: ReadonlySet<string> = new Set([
  "inconsistent",
  "no-results",
  "no-tests-ran",
  "not-loaded",
  "unstable-kill",
]);
/**
 * The tests or the process did fail with the mutant in place, as when ts-jest refuses to compile
 * it. Known limit: a test that fails on its own while the changed code is not loaded drops its
 * mutants from the score this way, up to WF-E309 (at least 3, and more than 25%).
 */
export const FAILED_BEFORE_LOAD: ReadonlySet<string> = new Set([
  "failed-without-load",
  "crash-before-load",
]);

/** The run gave no usable result and may hide a survivor. Mutants invalid at generation never ran. */
export const isUnusable = (m: ReportMutant): boolean =>
  m.status === "invalid" && m.statusReason !== null && MAY_HIDE_SURVIVOR.has(m.statusReason);

/** Caught once but not proven: killed in the optimistic pass. */
const caughtOnce = (m: ReportMutant): boolean =>
  isUnconfirmedKill(m) || (m.status === "invalid" && m.statusReason === "unstable-kill");

/** Why there was no result: the reason the run gave, also once it is counted as missed. */
export const noResultReason = (m: ReportMutant): string =>
  isCountedAsMissed(m)
    ? (m.statusReason ?? "").slice(COUNTED_AS_MISSED.length)
    : (m.statusReason ?? "");

const asMissed = (m: ReportMutant): ReportMutant => ({
  ...m,
  status: "survived",
  statusReason: `${COUNTED_AS_MISSED}${m.statusReason ?? m.status}`,
  killedBy: null,
  failureMessage: null,
});

export interface Unknowns {
  /** What to report: with the unknowns counted as missed when that makes the verdict worse. */
  readonly mutants: readonly ReportMutant[];
  /** Counting them as missed is strictly worse: every unknown is counted as missed in `mutants`. */
  readonly counted: boolean;
  /** Selected or escalated mutants that did not run (unconfirmed kills not included). */
  readonly notRun: number;
  readonly unconfirmed: number;
  /** Runs with no usable result, by reason. */
  readonly unusable: ReadonlyMap<string, number>;
  /** WF-E307 when the two extremes lead to different decisions; null otherwise. */
  readonly cause: CauseInput | null;
}

const UNUSABLE_HINT =
  "`wouldfail --verbose` shows those mutants: make every test load the changed code and run to its end whatever the code returns (no test name built from it, no session that stops early)";
const HINT =
  "raise `budget` in wouldfail.config.json, or narrow the change, so every selected mutant and confirmation can run";

export const NO_SITE_HINT =
  "the extra breaks on fully caught lines could not be checked here: add tests that fail on the changed lines' other mutants, or narrow the change";

/** Said wherever breaks were dropped for want of a canary site (PE ruling, trial13). */
export const NO_SITE_LIMIT =
  "wouldfail could not place a check break on these lines; this is a limit of wouldfail, not of your tests, and a larger budget does not help";

const SEVERITY: Readonly<Record<Verdict, number>> = { pass: 0, warn: 1, fail: 2 };

/**
 * `ran` holds the ids that were selected or escalated; `verdictOf` is the final verdict (score,
 * tamper, floor) of a mutant list; `decisionOf` what the context does with a verdict.
 */
export function settleUnknowns(
  mutants: readonly ReportMutant[],
  ran: ReadonlySet<string>,
  verdictOf: (ms: readonly ReportMutant[]) => ScoreVerdict,
  decisionOf: (v: Verdict) => string,
): Unknowns {
  const unknown = (m: ReportMutant) => ran.has(m.id) && (m.status === "not-run" || isUnusable(m));
  const unconfirmed = mutants.filter((m) => unknown(m) && isUnconfirmedKill(m)).length;
  const unusable = new Map<string, number>();
  for (const m of mutants.filter((x) => unknown(x) && isUnusable(x))) {
    const reason = m.statusReason ?? "";
    unusable.set(reason, (unusable.get(reason) ?? 0) + 1);
  }
  const notRun = mutants.filter((m) => unknown(m) && m.status === "not-run").length - unconfirmed;
  const counts = { notRun, unconfirmed, unusable };
  if (unconfirmed + notRun + unusable.size === 0) {
    return { ...counts, mutants, counted: false, cause: null };
  }
  const pessimistic = mutants.map((m) => (unknown(m) ? asMissed(m) : m));
  const optimistic = mutants.map((m) =>
    unknown(m) && caughtOnce(m) ? { ...m, status: "killed" as const } : m,
  );
  const low = verdictOf(pessimistic);
  const high = verdictOf(optimistic);
  // With nothing else scored the list as it stands has no verdict, so it decides nothing.
  const left = verdictOf(mutants);
  const same =
    low !== "unmeasured" &&
    high !== "unmeasured" &&
    decisionOf(low) === decisionOf(high) &&
    (left === "unmeasured" || decisionOf(left) === decisionOf(low));
  const counted = same && (left === "unmeasured" || SEVERITY[low] > SEVERITY[left]);
  // A Python escalation wave with no line that could take a canary is dropped, not cut off by
  // the budget (coordinator ruling): say so, and drop the budget hint when it is the only cause.
  const noSite = mutants.filter((m) => unknown(m) && m.statusReason === NO_CANARY_SITE).length;
  const stopped = notRun + unconfirmed;
  const late =
    noSite === 0
      ? " before the budget ran out"
      : noSite === stopped
        ? " because no line in the extra round could take a check break"
        : ` (${noSite} of them because no line in the extra round could take a check break, the rest before the budget ran out)`;
  return {
    ...counts,
    mutants: counted ? pessimistic : mutants,
    counted,
    cause: same
      ? null
      : {
          code: "WF-E307",
          message: `${describe(counts, late)}, and counting them as survived would change the outcome`,
          hint: stopped === 0 ? UNUSABLE_HINT : noSite === stopped ? NO_SITE_HINT : HINT,
        },
  };
}

/** `3 mutant(s) gave no usable result (2 inconsistent, 1 no-results)`. */
function unusableText(counts: ReadonlyMap<string, number>): string {
  const all = [...counts].sort(([a], [b]) => (a < b ? -1 : 1));
  const total = all.reduce((sum, [, count]) => sum + count, 0);
  return `${total} mutant(s) gave no usable result (${all.map(([why, count]) => `${count} ${why}`).join(", ")})`;
}

/**
 * `3 mutant(s) did not run and 2 suspicious kill(s) were not confirmed`; `late` follows what the
 * deadline stopped, never the runs without a usable result.
 */
export function describe(
  u: Pick<Unknowns, "notRun" | "unconfirmed" | "unusable">,
  late = "",
  extra: { readonly count: number; readonly why: readonly ("time" | "canary" | "no-site")[] } = {
    count: 0,
    why: [],
  },
): string {
  // Coordinator ruling 2026-12-24 (WF-W218 withdrawn): the unknowns from the extra round on fully
  // caught lines are named here, with why they were dropped.
  const reasons = [...new Set(extra.why)]
    .sort()
    .map((w) =>
      w === "time"
        ? "out of time"
        : w === "no-site"
          ? "no line in the extra round could take a check break"
          : "a check break did not finish",
    );
  const from =
    extra.count > 0
      ? ` (${extra.count} of them from the extra round on fully caught lines${reasons.length > 0 ? `, dropped: ${reasons.join(", ")}` : ""})`
      : "";
  const stopped = [
    ...(u.notRun > 0 ? [`${u.notRun} mutant(s) did not run${from}`] : []),
    ...(u.unconfirmed > 0 ? [`${u.unconfirmed} suspicious kill(s) were not confirmed`] : []),
  ];
  return [
    ...(stopped.length > 0 ? [`${stopped.join(" and ")}${late}`] : []),
    ...(u.unusable.size > 0 ? [unusableText(u.unusable)] : []),
  ].join("; ");
}

/**
 * The loop policy (03 §1.3 as amended by PLAN §3.6.3, §4.2, R5, R11, R12, premortem M12-M14).
 *
 * - An episode is the span between two allowed stops: after an allow, a new fingerprint starts
 *   a new episode and resets the round count (03 A5).
 * - At most `hook.maxRounds` blocks per episode (default 1, clamped to 3 by the config layer).
 *   Our counter is authoritative; the harness flag is a second guard: a re-entry
 *   (`stop_hook_active`) with no state entry counts as a used round (SEC-56).
 * - A fingerprint evaluated before returns its cached outcome (PLAN §3.6.3 wins over 03 §1.1
 *   step 2): a cached block blocks again while rounds remain (M12).
 * - Repo-caused errors, a red or flaky baseline included, block once per episode and count
 *   toward `maxRounds` (PLAN §4.2, R11, R12); environment errors allow with a notice.
 * - At the cap the stop is allowed and the human gets the remaining findings (FR-73).
 * - A check that was killed before it finished blocks once for that fingerprint (M14).
 */
import type { Outcome, SessionEntry } from "./state.ts";

export type Decision =
  | { readonly action: "allow"; readonly notices: readonly string[] }
  | { readonly action: "block"; readonly reason: string; readonly notices: readonly string[] };

export const ALLOW: Decision = { action: "allow", notices: [] };

export function allow(...notices: readonly string[]): Decision {
  return { action: "allow", notices };
}

/** The entry after the episode rules for this Stop (03 §1.3 first three lines). */
export function enterStop(
  entry: SessionEntry | null,
  fresh: SessionEntry,
  fingerprint: string,
  stopHookActive: boolean,
): SessionEntry {
  if (entry === null) {
    // SEC-56: a continuation we have no record of counts as a used round.
    return stopHookActive ? { ...fresh, roundsBlocked: 1 } : fresh;
  }
  if (entry.lastAllowed && entry.lastFingerprint !== fingerprint) {
    return {
      ...entry,
      episode: entry.episode + 1,
      roundsBlocked: 0,
      errorBlocked: [],
      previousSurvivors: [],
      killedBlocked: null,
    };
  }
  return entry;
}

/** A repeat Stop on an allowed fingerprint (a question-and-answer turn): nothing to say again. */
export function isRepeatAllow(entry: SessionEntry, fingerprint: string): boolean {
  return entry.lastAllowed && entry.lastFingerprint === fingerprint && entry.outcome !== null;
}

function sendBacks(n: number): string {
  return n === 1 ? "1 send-back" : `${n} send-backs`;
}

/** The human notice for an allow: the summary line, then the details. */
function allowNotices(outcome: Outcome, roundsBlocked: number, extra: readonly string[]): string[] {
  const lines: string[] = [];
  if (outcome.summary !== null) {
    lines.push(
      roundsBlocked > 0
        ? `${outcome.summary} after ${sendBacks(roundsBlocked)}.`
        : `${outcome.summary}.`,
    );
  }
  if (outcome.summary !== null || outcome.kind !== "clean") {
    lines.push(...outcome.details);
  }
  return [...lines, ...extra];
}

export interface Applied {
  readonly decision: Decision;
  readonly entry: SessionEntry;
}

const isHomeNotice = (line: string): boolean => /\bWF-W212\b/.test(line);

/** The notice lines this Stop shows: WF-W212 only if the session has not had it yet. */
export function sessionNotices(entry: SessionEntry, lines: readonly string[]): string[] {
  return entry.homeNoticed === true ? lines.filter((l) => !isHomeNotice(l)) : [...lines];
}

/**
 * The decision for `outcome` on `fingerprint`, and the entry to store. `extra` are this run's
 * notices (WF-W101, WF-W206, WF-W207, ...): they go with the decision either way.
 */
export function applyOutcome(input: {
  readonly entry: SessionEntry;
  readonly fingerprint: string;
  readonly outcome: Outcome;
  readonly maxRounds: number;
  readonly now: number;
  readonly extra: readonly string[];
}): Applied {
  const { entry, fingerprint, now } = input;
  // "Notices on cached hook answers": the check's own notices are stored with its outcome, and a
  // Stop answered from the cache repeats them, before this Stop's own, each once.
  const all = [...new Set([...(input.outcome.notices ?? []), ...input.extra])];
  const outcome: Outcome = { ...input.outcome, notices: all };
  // "PE-24, how often WF-W212 shows": once per session, with its first answer.
  const extra = sessionNotices(input.entry, all);
  const homeNoticed = input.entry.homeNoticed === true || extra.some(isHomeNotice);
  const maxRounds = Math.min(3, Math.max(1, Math.trunc(input.maxRounds)));
  const base: SessionEntry = {
    ...entry,
    updatedAt: now,
    lastFingerprint: fingerprint,
    outcome,
    running: null,
    ...(homeNoticed ? { homeNoticed: true } : {}),
  };
  const roundsLeft = entry.roundsBlocked < maxRounds;
  const code = outcome.code ?? outcome.kind;
  const blocks =
    roundsLeft &&
    outcome.reason !== null &&
    (outcome.kind === "block" ||
      (outcome.kind === "repo-error" && !entry.errorBlocked.includes(code)));
  if (blocks && outcome.reason !== null) {
    return {
      decision: { action: "block", reason: outcome.reason, notices: [...extra] },
      entry: {
        ...base,
        roundsBlocked: entry.roundsBlocked + 1,
        lastAllowed: false,
        errorBlocked:
          outcome.kind === "repo-error" ? [...entry.errorBlocked, code] : entry.errorBlocked,
      },
    };
  }
  const notices = allowNotices(outcome, entry.roundsBlocked, extra);
  return {
    decision: allow(...notices),
    entry: { ...base, lastAllowed: true },
  };
}

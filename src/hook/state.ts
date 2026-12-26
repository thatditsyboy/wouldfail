/**
 * `hook-state.json` (03 §1.1, SEC-56, TC-HK-022): one entry per `harness:session_id`, plus a
 * per-repository record of the last successful check (R-PM4, N-PM-10, OQ-16).
 *
 * What is kept: round and episode counters, the last fingerprint, the outcome cached for it,
 * survivor fingerprints, equivalence claims (id and reason text only), a `running` record for
 * the check in flight (premortem M14). What is never kept: transcript text, prompts, the
 * assistant message beyond parsed claims, `user_email`, model ids, absolute paths.
 *
 * Parsing is strict: an entry with any field of the wrong type is dropped, so a corrupt or
 * forged entry reads as "no entry" (R-PM5). Entries older than 14 days are pruned on write.
 */

export const STATE_VERSION = 1;
export const PRUNE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const FINGERPRINT = /^[0-9a-f]{64}$/;

/** What one evaluation of one fingerprint came to; the decision also needs the round count. */
export type OutcomeKind =
  /** nothing to check: no change, documentation only, or nothing mutable and no finding */
  | "clean"
  /** measured, verdict below `hook.blockOn` */
  | "pass"
  /** measured, verdict at or above `hook.blockOn` */
  | "block"
  /** cannot measure, caused by the change or the repository: blocks once (PLAN §4.2, R12) */
  | "repo-error"
  /** cannot measure for a reason the change did not cause: allow with a notice */
  | "env-error";

export interface Outcome {
  readonly kind: OutcomeKind;
  /** The agent message for `block` and `repo-error`. */
  readonly reason: string | null;
  /** One-line summary for the human (`wouldfail: FAIL 4/11 (36%)`), null for `clean`. */
  readonly summary: string | null;
  /** Human notice lines for an allow: survivors, tamper, excluded files, the report path. */
  readonly details: readonly string[];
  /** The error code for the two error kinds (once-per-episode bookkeeping). */
  readonly code: string | null;
  /** sha256 of `last-report.json` as written with this outcome; null when none was written. */
  readonly reportSha: string | null;
  /**
   * The notice lines of the check that produced this outcome (WF-W212 and every other code): a
   * Stop answered from the cache repeats them ("Notices on cached hook answers"). Absent in
   * state written before they were stored.
   */
  readonly notices?: readonly string[];
}

export interface Running {
  readonly fingerprint: string;
  readonly pid: number;
  readonly startedAt: number;
}

export interface SessionEntry {
  readonly updatedAt: number;
  /** wouldfail version that wrote the entry; a cached outcome from another version is ignored. */
  readonly version: string;
  readonly episode: number;
  readonly roundsBlocked: number;
  readonly lastFingerprint: string | null;
  readonly lastAllowed: boolean;
  /** Outcome for `lastFingerprint`. */
  readonly outcome: Outcome | null;
  /** Error codes that already blocked once in this episode. */
  readonly errorBlocked: readonly string[];
  readonly previousSurvivors: readonly string[];
  readonly claims: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
  readonly running: Running | null;
  /** The killed-check block was given for this fingerprint (once, M14). */
  readonly killedBlocked: string | null;
  /** OQ-16: the one WF-E208 notice of this session was given. */
  readonly noDefaultNoticed: boolean;
  /** P8-W3: the episode in which a no-op Stop last gave the WF-W207 notice. */
  readonly localBaseNoticed: number | null;
  /** Review m5: the fingerprint allowed last time because background tasks were running. */
  readonly backgroundFingerprint: string | null;
  /**
   * "PE-24, how often WF-W212 shows": the real-HOME notice was given in this session. It shows
   * with the session's first answer only; the report JSON always carries it.
   */
  readonly homeNoticed?: boolean;
}

export interface RepoRecord {
  /** The last check that ran tests successfully (R-PM4): what a later run is compared with. */
  readonly lastSuccess: {
    readonly at: number;
    readonly defaultBranch: string;
    readonly runners: ReadonlyArray<{
      readonly root: string;
      readonly runner: string;
      readonly version: string | null;
    }>;
  } | null;
}

export interface HookState {
  readonly version: typeof STATE_VERSION;
  readonly sessions: Readonly<Record<string, SessionEntry>>;
  readonly repo: RepoRecord;
}

export function emptyState(): HookState {
  return { version: STATE_VERSION, sessions: {}, repo: { lastSuccess: null } };
}

export function newEntry(version: string, now: number): SessionEntry {
  return {
    updatedAt: now,
    version,
    episode: 1,
    roundsBlocked: 0,
    lastFingerprint: null,
    lastAllowed: false,
    outcome: null,
    errorBlocked: [],
    previousSurvivors: [],
    claims: [],
    running: null,
    killedBlocked: null,
    noDefaultNoticed: false,
    localBaseNoticed: null,
    backgroundFingerprint: null,
  };
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const strOrNull = (v: unknown, max: number): v is string | null => v === null || isStr(v, max);
const strArray = (v: unknown, max: number, items: number): v is string[] =>
  Array.isArray(v) && v.length <= items && v.every((x) => isStr(x, max));
const fingerprintOrNull = (v: unknown): v is string | null =>
  v === null || (typeof v === "string" && FINGERPRINT.test(v));

const KINDS: readonly OutcomeKind[] = ["clean", "pass", "block", "repo-error", "env-error"];

function outcomeOf(v: unknown): Outcome | null | undefined {
  if (v === null) {
    return null;
  }
  if (!isObj(v)) {
    return undefined;
  }
  const { kind, reason, summary, details, code, reportSha, notices } = v;
  if (
    !KINDS.includes(kind as OutcomeKind) ||
    !strOrNull(reason, 16_000) ||
    !strOrNull(summary, 1000) ||
    !strArray(details, 1000, 50) ||
    !strOrNull(code, 16) ||
    !fingerprintOrNull(reportSha) ||
    (notices !== undefined && !strArray(notices, 1000, 50))
  ) {
    return undefined;
  }
  return {
    kind: kind as OutcomeKind,
    reason,
    summary,
    details,
    code,
    reportSha,
    ...(notices === undefined ? {} : { notices: notices as string[] }),
  };
}

function runningOf(v: unknown): Running | null | undefined {
  if (v === null) {
    return null;
  }
  if (!isObj(v) || !fingerprintOrNull(v["fingerprint"]) || v["fingerprint"] === null) {
    return undefined;
  }
  const { pid, startedAt } = v;
  return isInt(pid, 1) && isInt(startedAt)
    ? { fingerprint: v["fingerprint"] as string, pid, startedAt }
    : undefined;
}

function claimsOf(v: unknown): SessionEntry["claims"] | undefined {
  if (!Array.isArray(v) || v.length > 20) {
    return undefined;
  }
  const out: { id: string; reason: string }[] = [];
  for (const item of v) {
    if (!isObj(item) || !isStr(item["id"], 12) || !isStr(item["reason"], 300)) {
      return undefined;
    }
    out.push({ id: item["id"], reason: item["reason"] });
  }
  return out;
}

/** One entry, or undefined when any field is missing or of the wrong type. */
export function entryOf(v: unknown): SessionEntry | undefined {
  if (!isObj(v)) {
    return undefined;
  }
  const outcome = outcomeOf(v["outcome"]);
  const running = runningOf(v["running"]);
  const claims = claimsOf(v["claims"]);
  const e = v;
  if (
    outcome === undefined ||
    running === undefined ||
    claims === undefined ||
    !isInt(e["updatedAt"]) ||
    !isStr(e["version"], 64) ||
    !isInt(e["episode"], 1) ||
    !isInt(e["roundsBlocked"], 0, 1000) ||
    !fingerprintOrNull(e["lastFingerprint"]) ||
    typeof e["lastAllowed"] !== "boolean" ||
    !strArray(e["errorBlocked"], 16, 50) ||
    !strArray(e["previousSurvivors"], 300, 1000) ||
    !fingerprintOrNull(e["killedBlocked"]) ||
    typeof e["noDefaultNoticed"] !== "boolean" ||
    !(
      e["localBaseNoticed"] === undefined ||
      e["localBaseNoticed"] === null ||
      isInt(e["localBaseNoticed"], 1)
    ) ||
    !(e["backgroundFingerprint"] === undefined || fingerprintOrNull(e["backgroundFingerprint"])) ||
    !(e["homeNoticed"] === undefined || typeof e["homeNoticed"] === "boolean")
  ) {
    return undefined;
  }
  return {
    updatedAt: e["updatedAt"],
    version: e["version"],
    episode: e["episode"],
    roundsBlocked: e["roundsBlocked"],
    lastFingerprint: e["lastFingerprint"],
    lastAllowed: e["lastAllowed"],
    outcome,
    errorBlocked: e["errorBlocked"],
    previousSurvivors: e["previousSurvivors"],
    claims,
    running,
    killedBlocked: e["killedBlocked"],
    noDefaultNoticed: e["noDefaultNoticed"],
    localBaseNoticed: typeof e["localBaseNoticed"] === "number" ? e["localBaseNoticed"] : null,
    backgroundFingerprint:
      typeof e["backgroundFingerprint"] === "string" ? e["backgroundFingerprint"] : null,
    ...(e["homeNoticed"] === true ? { homeNoticed: true } : {}),
  };
}

function repoOf(v: unknown): RepoRecord {
  if (!isObj(v) || !isObj(v["lastSuccess"])) {
    return { lastSuccess: null };
  }
  const s = v["lastSuccess"];
  const runners = s["runners"];
  if (
    !isInt(s["at"]) ||
    !isStr(s["defaultBranch"], 256) ||
    !Array.isArray(runners) ||
    runners.length > 50 ||
    !runners.every(
      (r) =>
        isObj(r) && isStr(r["root"], 1024) && isStr(r["runner"], 32) && strOrNull(r["version"], 64),
    )
  ) {
    return { lastSuccess: null };
  }
  return {
    lastSuccess: {
      at: s["at"],
      defaultBranch: s["defaultBranch"],
      runners: (runners as Json[]).map((r) => ({
        root: r["root"] as string,
        runner: r["runner"] as string,
        version: r["version"] as string | null,
      })),
    },
  };
}

/** Parses the state file; anything unusable reads as the empty state. */
export function parseState(bytes: Buffer | null): HookState {
  if (bytes === null) {
    return emptyState();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return emptyState();
  }
  if (!isObj(raw) || raw["version"] !== STATE_VERSION || !isObj(raw["sessions"])) {
    return emptyState();
  }
  const sessions: Record<string, SessionEntry> = {};
  for (const [key, value] of Object.entries(raw["sessions"])) {
    const entry = /^(claude|codex):[A-Za-z0-9-]{1,128}$/.test(key) ? entryOf(value) : undefined;
    if (entry !== undefined) {
      sessions[key] = entry;
    }
  }
  return { version: STATE_VERSION, sessions, repo: repoOf(raw["repo"]) };
}

/** The state as written: entries older than 14 days pruned, at most 200 kept (newest first). */
export function serializeState(state: HookState, now: number): string {
  const kept = Object.entries(state.sessions)
    .filter(([, e]) => now - e.updatedAt <= PRUNE_AFTER_MS)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_SESSIONS);
  return `${JSON.stringify({ version: STATE_VERSION, sessions: Object.fromEntries(kept), repo: state.repo }, null, 2)}\n`;
}

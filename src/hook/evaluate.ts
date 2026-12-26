/**
 * One fingerprint's decision under the per-repository lock (03 §1.1 steps 4-8, §1.3, PLAN
 * §3.6.3, R-PM5, premortem M13, M14):
 *
 * 1. lock busy for another fingerprint → allow with a notice, never silently;
 * 2. the previous check of this fingerprint was killed, or stopped by a signal → block once,
 *    then run it again under the round limit (M14, P8-W2, P8-W7);
 * 3. this fingerprint was evaluated → its cached outcome under the round rules; a cached allow
 *    only while `last-report.json` still hashes to what was recorded (R-PM5);
 * 4. otherwise the engine, with a `running` record written first so a kill is noticed.
 *
 * A block is returned only when the entry that counts it was saved and read back (P8-W1).
 */
import {
  ERROR_CATALOGUE,
  READ_GAP_CODES,
  REPORT_ONLY,
  type WouldfailError,
} from "../core/errors.ts";
import { type HookBase, NO_DEFAULT_BRANCH, NO_DEFAULT_BRANCH_FIX } from "../core/hook-scope.ts";
import type { ReportV1 } from "../core/report-types.ts";
import { VERSION } from "../core/version.ts";
import {
  ALLOW,
  type Applied,
  allow,
  applyOutcome,
  type Decision,
  enterStop,
  isRepeatAllow,
  sessionNotices,
} from "./decide.ts";
import { parseClaims } from "./input.ts";
import { acquireLock } from "./lock.ts";
import { type HookPolicy, outcomeFromError, outcomeFromReport } from "./outcome.ts";
import { noticeReserve } from "./output.ts";
import {
  lockDeps,
  readState,
  reportStillMatches,
  type Session,
  saveEntry,
  settle,
  sha256,
  shownReportPath,
  UNSAVED_NOTICE,
  writeEntry,
} from "./session.ts";
import {
  type HookState,
  newEntry,
  type Outcome,
  type RepoRecord,
  type SessionEntry,
} from "./state.ts";
import { REPORT_FILE, writeAtomic } from "./store.ts";

/**
 * How long a second hook on the same fingerprint waits for the first (TC-HK-025): the first
 * finishes by 165 s (M14), and this stays under the plugin launcher's 170 s kill.
 */
const SAME_WAIT_MS = 160_000;

const UNWRITABLE_NOTICE =
  "wouldfail: NOT MEASURED: .git/wouldfail cannot be written, so rounds cannot be counted and the stop was allowed.";

const KILLED: Outcome = {
  kind: "repo-error",
  reason: [
    "## wouldfail: NOT MEASURED · the previous check was killed",
    "",
    "wouldfail (an automated check) found that the previous check of this exact change was killed or stopped by a signal before it finished. Nothing was scored; this is not a verdict on your tests.",
    "",
    "How to finish:",
    "1. Make sure no test kills, signals or waits on the processes that run it (for example by walking parent process ids).",
    "2. Then finish normally. wouldfail re-checks automatically.",
  ].join("\n"),
  summary:
    "wouldfail: NOT MEASURED: the previous check was killed or stopped by a signal before it finished",
  details: [],
  code: "killed",
  reportSha: null,
};

export async function evaluate(
  s: Session,
  base: HookBase,
  fingerprint: string,
  policy: HookPolicy,
): Promise<Decision> {
  const lock = await acquireLock(s.dir, fingerprint, lockDeps(s, 120), SAME_WAIT_MS);
  if (lock.kind === "unwritable") {
    return allow(...s.notices.lines(), UNWRITABLE_NOTICE);
  }
  if (lock.kind === "busy") {
    return allow(
      ...s.notices.lines(),
      "wouldfail: NOT MEASURED: another wouldfail check is running in this repository; the stop was allowed.",
    );
  }
  if (lock.kind === "same-finished") {
    // The plugin and a settings hook fired for one Stop: reuse the other run's result.
    const entry = readState(s.dir).sessions[s.input.sessionKey];
    if (entry?.lastFingerprint === fingerprint && entry.updatedAt >= s.startedAt) {
      return entry.lastAllowed || entry.outcome?.reason == null
        ? ALLOW
        : {
            action: "block",
            reason: entry.outcome.reason,
            notices: sessionNotices(entry, [
              ...new Set([...(entry.outcome.notices ?? []), ...s.notices.lines()]),
            ]),
          };
    }
    return evaluate(s, base, fingerprint, policy);
  }
  try {
    return await evaluateLocked(s, base, fingerprint, policy);
  } finally {
    lock.release();
  }
}

function withClaims(s: Session, entry: SessionEntry): SessionEntry {
  const claims = parseClaims(s.input.lastAssistantMessage);
  if (claims.length === 0) {
    return entry;
  }
  const ids = new Set(claims.map((c) => c.id));
  // 03 §2.6: a claim is recorded for the reviewer; it never changes a score or a verdict.
  s.notices.add(
    `wouldfail: the agent claims ${claims.map((c) => c.id).join(", ")} equivalent; the claim is recorded for the reviewer and changes no score.`,
  );
  return {
    ...entry,
    claims: [...entry.claims.filter((c) => !ids.has(c.id)), ...claims].slice(-20),
  };
}

/** Steps 2 and 3: a decision without the engine, or null when the engine must run. */
function cached(
  s: Session,
  state: HookState,
  stored: SessionEntry | null,
  entry: SessionEntry,
  fingerprint: string,
  apply: (outcome: Outcome) => Applied,
): Decision | null {
  const running = entry.running;
  const killed =
    running !== null &&
    running.fingerprint === fingerprint &&
    running.pid !== s.deps.pid &&
    !s.deps.isAlive(running.pid);
  if (killed && entry.killedBlocked !== fingerprint) {
    const applied = apply(KILLED);
    return settle(s, state, {
      ...applied,
      entry: { ...applied.entry, killedBlocked: fingerprint },
    });
  }
  // P8-W7 (P8-23 withdrawn): after its one block, a killed check is run again. The kill block is
  // never served from cache, and the "already blocked" marker alone allows nothing, so a forged
  // marker can never do better than no state; the round limit (P8-W1) bounds the blocks.
  if (
    killed ||
    stored === null ||
    stored.version !== VERSION ||
    entry.outcome === null ||
    entry.outcome.code === KILLED.code ||
    entry.lastFingerprint !== fingerprint
  ) {
    return null;
  }
  const trusted = reportStillMatches(s.dir, entry.outcome);
  if (isRepeatAllow(entry, fingerprint) && trusted) {
    return ALLOW;
  }
  const applied = apply(entry.outcome);
  if (applied.decision.action === "allow" && !trusted) {
    return null;
  }
  return settle(s, state, applied);
}

async function evaluateLocked(
  s: Session,
  base: HookBase,
  fingerprint: string,
  policy: HookPolicy,
): Promise<Decision> {
  const state = readState(s.dir);
  const stored = state.sessions[s.input.sessionKey] ?? null;
  const fresh = newEntry(VERSION, s.deps.now());
  const entry = withClaims(s, enterStop(stored, fresh, fingerprint, s.input.stopHookActive));
  const apply = (outcome: Outcome, e: SessionEntry = entry): Applied =>
    applyOutcome({
      entry: e,
      fingerprint,
      outcome,
      maxRounds: policy.maxRounds,
      now: s.deps.now(),
      extra: s.notices.lines(),
    });
  const fast = cached(s, state, stored, entry, fingerprint, (o) => apply(o));
  if (fast !== null) {
    return fast;
  }
  // Record the run first so a kill or a signal is noticed by the next Stop (M14, P8-W2). If the
  // record cannot be saved, no later block could be either (P8-W1): allow now.
  const running = { ...entry, running: { fingerprint, pid: s.deps.pid, startedAt: s.deps.now() } };
  if (!saveEntry(s, state, running)) {
    return allow(...s.notices.lines(), UNSAVED_NOTICE);
  }
  let measured: Measured | null;
  try {
    measured = await measure(s, base, entry, policy, state.repo);
  } catch (error: unknown) {
    // m1: a throw is not a kill; the next Stop must not blame a test.
    writeEntry(s, state, { ...entry, running: null });
    throw error;
  }
  if (measured === null) {
    // P8-W2: the running record stays, so the next Stop on this change notices the stop. It
    // blocks once only while that block is still owed and a round is left (delta 2 D2-m1);
    // after it, the next Stop runs the check again (P8-W7).
    const next =
      entry.killedBlocked === fingerprint
        ? "rerun"
        : entry.roundsBlocked < policy.maxRounds
          ? "block"
          : "capped";
    return allow(...s.notices.lines(), interruptedNotice(next));
  }
  const applied = apply(measured.outcome, measured.entry);
  return settle(s, state, applied, measured.repo);
}

/** The allow notice for a check a signal stopped, worded by what the next Stop will do. */
export function interruptedNotice(next: "block" | "rerun" | "capped"): string {
  const what = {
    block: "the next stop of this change blocks once",
    rerun: "the next stop of this change runs the check again",
    capped: "the round limit is used up, so the next stop of this change is not blocked",
  }[next];
  return `wouldfail: NOT MEASURED: the check was stopped by a signal, so the stop was allowed; ${what}.`;
}

interface Measured {
  readonly outcome: Outcome;
  readonly entry: SessionEntry;
  readonly repo: RepoRecord;
}

/** Step 4: the engine. Null when a signal interrupted it. */
async function measure(
  s: Session,
  base: HookBase,
  entry: SessionEntry,
  policy: HookPolicy,
  repo: RepoRecord,
): Promise<Measured | null> {
  const engine = await s.deps.loadEngine();
  const result = await engine.runEngine({
    root: s.hook.repo.root,
    env: s.deps.env,
    logger: s.logger,
    monotonic: s.deps.monotonic,
    started: s.deps.monotonic(),
    startedAt: new Date(s.deps.now()).toISOString(),
    warn: (text) => s.deps.stderr(`wouldfail: warning: ${text}\n`),
    blockOn: policy.blockOn,
    ...(s.deps.onInterrupt === undefined ? {} : { onInterrupt: s.deps.onInterrupt }),
  });
  const reportPath = shownReportPath(s.hook);
  if (result.kind === "interrupted") {
    return null;
  }
  if (result.kind === "error") {
    return { outcome: errorOutcome(result.error, reportPath), entry, repo };
  }
  // The engine's read-gap notices (WF-E326, WF-E327 on a FAIL) and its report-only ones (WF-W220,
  // kept from the agent's text) stay; the rest are the Stop's own.
  const report: ReportV1 = {
    ...result.report,
    notices: [
      ...result.report.notices.filter((n) => READ_GAP_CODES.has(n.code) || REPORT_ONLY.has(n.code)),
      ...s.notices.forReport(),
    ].slice(0, 50),
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  writeAtomic(s.dir, REPORT_FILE, text);
  const next = entry.roundsBlocked + 1;
  const round = { current: next, max: policy.maxRounds, last: next >= policy.maxRounds };
  const outcome = outcomeFromReport({
    blocks: engine.blocks,
    report,
    policy,
    reason: () =>
      engine.renderHookMessage(report, {
        round,
        reportPath,
        reserveBytes: noticeReserve(s.notices.lines()),
      }),
    reportSha: sha256(text),
    reportPath,
    repo,
  });
  const ran = report.summary.error === null && report.run.packages.length > 0;
  const survivors = report.mutants
    .filter((m) => m.status === "survived" || m.status === "uncovered")
    .map((m) => m.fingerprint);
  return {
    outcome,
    entry: { ...entry, previousSurvivors: survivors.slice(0, 1000) },
    repo: ran
      ? {
          lastSuccess: {
            at: s.deps.now(),
            // The hook's own resolution of the default branch (R-WD2), the one P8-W3 compares.
            defaultBranch: base.defaultBranch,
            runners: report.run.packages.map((p) => ({
              root: p.root,
              runner: p.runner,
              version: p.runnerVersion,
            })),
          },
        }
      : repo,
  };
}

/**
 * P8-W4: whether an error the hook met was caused by the repository's state. Repo-class codes,
 * a missing merge base (an orphan or rewritten history, WF-E311), and a git command that ran and
 * failed on this repository (a corrupt index, output past the buffer). Git that cannot start at
 * all is the environment's.
 */
export function repoCaused(error: WouldfailError): boolean {
  if (ERROR_CATALOGUE[error.code].errorClass === "repo" || error.code === "WF-E311") {
    return true;
  }
  return (
    error.code === "WF-E401" &&
    (/^internal error: git .+ failed/.test(error.message) || /ENOBUFS/.test(error.message))
  );
}

/**
 * Delta m-D1: a title that says what happened when the catalogue's would mislead. A git command
 * that failed on this repository is not "a bug in wouldfail", and a filter driver that cannot be
 * switched off is not a sandbox-isolation failure.
 */
function causeOf(error: WouldfailError): { title?: string; hint: string } {
  if (error.code === "WF-E401" && repoCaused(error)) {
    return {
      title: "git could not read this repository",
      hint: "repair the repository so `git status` works (a corrupt index is rebuilt with `rm .git/index && git reset`)",
    };
  }
  if (error.code === "WF-E309" && error.message.startsWith("the git filter driver")) {
    return {
      title: "a git filter driver in the repository's config cannot be switched off",
      hint: error.hint,
    };
  }
  return { hint: error.hint };
}

/** An error thrown before a report existed: its class decides (P8-W4, R-PM4). */
function errorOutcome(error: WouldfailError, reportPath: string | null): Outcome {
  return outcomeFromError({
    code: error.code,
    message: error.code.startsWith("WF-E2")
      ? `the wouldfail config on the default branch cannot be used (${error.message})`
      : error.message,
    ...causeOf(error),
    repoCaused: repoCaused(error),
    reportPath,
  });
}

/**
 * A repo-caused stop that has no report (OQ-16, P8-W3, P8-W4): blocks once per episode under the
 * lock and the saved-round rule (P8-W1), then allows with the notice.
 */
async function blockOnce(s: Session, fingerprint: string, outcome: Outcome): Promise<Decision> {
  const lock = await acquireLock(s.dir, fingerprint, lockDeps(s, 120), 10_000);
  if (lock.kind !== "acquired") {
    const why = lock.kind === "unwritable" ? [UNWRITABLE_NOTICE] : [];
    return allow(...s.notices.lines(), outcome.summary ?? "wouldfail: NOT MEASURED.", ...why);
  }
  try {
    const state = readState(s.dir);
    const stored = state.sessions[s.input.sessionKey] ?? null;
    const fresh = newEntry(VERSION, s.deps.now());
    const entry = enterStop(stored, fresh, fingerprint, s.input.stopHookActive);
    const applied = applyOutcome({
      entry,
      fingerprint,
      outcome,
      maxRounds: 1,
      now: s.deps.now(),
      extra: s.notices.lines(),
    });
    return settle(s, state, applied);
  } finally {
    lock.release();
  }
}

/** A fingerprint for a stop whose changed set cannot be listed: the cause and HEAD. */
function errorFingerprint(s: Session, code: string): string {
  return sha256(`wouldfail-error\0${VERSION}\0${code}\0${s.hook.repo.headSha}`);
}

/**
 * P8-W4: a WouldfailError on the fast path (repository, base, changed set). A repo-class code
 * blocks once; any other class allows with NOT MEASURED, the catalogue title and the fix.
 */
export async function errorStop(s: Session, error: WouldfailError): Promise<Decision> {
  const outcome = errorOutcome(error, shownReportPath(s.hook));
  if (outcome.kind !== "repo-error") {
    return allow(...s.notices.lines(), outcome.summary ?? "", ...outcome.details);
  }
  return blockOnce(s, errorFingerprint(s, error.code), outcome);
}

/** OQ-16: no default branch. Blocks once if one resolved at the last successful run. */
export async function noDefaultBranch(s: Session, error: WouldfailError): Promise<Decision> {
  const state = readState(s.dir);
  const known = state.repo.lastSuccess?.defaultBranch ?? null;
  if (known !== null) {
    const shown = /^[A-Za-z0-9._/-]{1,100}$/.test(known) ? known : "the default branch";
    const outcome = outcomeFromError({
      code: error.code,
      message: `the default branch (${shown}) resolved at the last successful check and is gone now`,
      hint: "restore the default branch ref with `git fetch origin` and `git remote set-head origin --auto`",
      repoCaused: true,
      reportPath: shownReportPath(s.hook),
    });
    return blockOnce(s, errorFingerprint(s, error.code), outcome);
  }
  const fingerprint = errorFingerprint(s, error.code);
  const lock = await acquireLock(s.dir, fingerprint, lockDeps(s, 120), 10_000);
  if (lock.kind !== "acquired") {
    return allow(...s.notices.lines(), noDefaultNotice(error.code));
  }
  try {
    const fresh = readState(s.dir);
    const stored = fresh.sessions[s.input.sessionKey] ?? null;
    const entry = enterStop(
      stored,
      newEntry(VERSION, s.deps.now()),
      fingerprint,
      s.input.stopHookActive,
    );
    if (entry.noDefaultNoticed) {
      return allow(...s.notices.lines());
    }
    writeEntry(s, fresh, { ...entry, noDefaultNoticed: true });
    return allow(...s.notices.lines(), noDefaultNotice(error.code));
  } finally {
    lock.release();
  }
}

/**
 * P8-W3: the base is a local branch now, but a remote-tracking default ref resolved at the last
 * successful check. That ref vanished, so the agent's own branch became the base: block once per
 * episode, then null so the Stop is evaluated against the local base with its WF-W207 notice.
 */
export async function vanishedRemoteBase(
  s: Session,
  base: HookBase,
  was: string,
): Promise<Decision | null> {
  const fingerprint = sha256(`wouldfail-vanished\0${VERSION}\0${was}\0${base.base}`);
  const stored = readState(s.dir).sessions[s.input.sessionKey] ?? null;
  const entry = enterStop(
    stored,
    newEntry(VERSION, s.deps.now()),
    fingerprint,
    s.input.stopHookActive,
  );
  if (entry.errorBlocked.includes("WF-W207")) {
    return null;
  }
  const shown = /^[A-Za-z0-9._/-]{1,100}$/.test(was) ? was : "the remote-tracking default ref";
  const outcome = outcomeFromError({
    code: "WF-W207",
    message: `the default branch ${shown} resolved at the last successful check and is gone; the base is now the local branch ${base.defaultBranch}, which the agent can write`,
    hint: "restore the default ref with `git fetch origin` and `git remote set-head origin --auto`",
    repoCaused: true,
    reportPath: shownReportPath(s.hook),
  });
  return blockOnce(s, fingerprint, outcome);
}

function noDefaultNotice(code: string): string {
  return `wouldfail: notice ${code}: ${NO_DEFAULT_BRANCH}, so the change was not checked. Fix: ${NO_DEFAULT_BRANCH_FIX}.`;
}

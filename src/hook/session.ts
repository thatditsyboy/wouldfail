/**
 * What one Stop carries through the hook: its ports, its parsed input, the repository, the state
 * directory and the notices collected on the way (OQ-07). Small helpers over them live here.
 */
import { createHash } from "node:crypto";
import { type Advisory, oneLine } from "../core/errors.ts";
import { type HookGit, processCommand } from "../core/hook-scope.ts";
import type { Logger } from "../core/log.ts";
import type { ReportV1, Verdict } from "../core/report-types.ts";
import { VERSION } from "../core/version.ts";
import type { Harness, HookArgv } from "./argv.ts";
import type { Decision } from "./decide.ts";
import type { EngineInput, EngineResult } from "./engine.ts";
import type { HookInput } from "./input.ts";
import type { LockDeps } from "./lock.ts";
import type { MessageOptions } from "./message.ts";
import type { HookPolicy } from "./outcome.ts";
import {
  type HookState,
  type Outcome,
  parseState,
  type SessionEntry,
  serializeState,
} from "./state.ts";
import { REPORT_FILE, readReportBytes, readStateBytes, STATE_FILE, writeAtomic } from "./store.ts";

export interface HookDeps {
  readonly argv: readonly string[];
  /** The harness's stdin, read up to the cap (MAX_INPUT_BYTES + 1). */
  readonly stdin: () => Promise<Buffer>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly monotonic: () => number;
  readonly pid: number;
  /** Logs and diagnostics (never stdout). */
  readonly stderr: (text: string) => void;
  readonly isAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  /** The engine path, imported lazily (PLAN §3.6.3). */
  readonly loadEngine: () => Promise<{
    runEngine: (input: EngineInput) => Promise<EngineResult>;
    /**
     * The block reason (Phase 6's agent reporter). It lives with the engine so the reporter is
     * loaded only when a report exists, never on a no-op or cached Stop (TC-HK-045).
     */
    renderHookMessage: (report: ReportV1, options: MessageOptions) => string;
    /** The hook's block test, `hookBlocks` (src/score/exit.ts) as a boolean. */
    blocks: (verdict: Verdict, blockOn: "warn" | "fail") => boolean;
  }>;
  readonly onInterrupt?: (stop: () => void) => void;
}

/** Notices for this Stop, de-duplicated: one per warning code (one per text for WF-W206). */
export class Notices {
  private readonly byKey = new Map<string, string>();
  private readonly advisories = new Map<string, Advisory>();

  add(text: string, key: string = text): void {
    if (!this.byKey.has(key)) {
      this.byKey.set(key, oneLine(text));
    }
  }

  advisory(advisory: Advisory): void {
    const key =
      advisory.code === "WF-W206" ? `${advisory.code}:${advisory.message}` : advisory.code;
    if (!this.advisories.has(key)) {
      this.advisories.set(key, advisory);
      this.add(`wouldfail: notice ${advisory.code}: ${advisory.message}`, key);
    }
  }

  lines(): string[] {
    return [...this.byKey.values()];
  }

  /** The warning codes and messages, for `last-report.json` (OQ-07). */
  forReport(): Array<{ code: string; message: string }> {
    return [...this.advisories.values()].map((a) => ({
      code: a.code,
      message: oneLine(a.message),
    }));
  }
}

export interface Session {
  readonly deps: HookDeps;
  readonly args: HookArgv;
  readonly harness: Harness;
  readonly input: HookInput;
  readonly hook: HookGit;
  readonly dir: string;
  readonly logger: Logger;
  readonly notices: Notices;
  /** Wall-clock ms when this Stop started (for the shared-lock replay). */
  readonly startedAt: number;
}

export const sha256 = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

/** The report path as shown: repo-relative when the git dir is inside the work tree (R13). */
export function shownReportPath(hook: HookGit): string | null {
  const { root, gitDir } = hook.repo;
  if (!gitDir.startsWith(`${root}/`)) {
    return null;
  }
  const rel = `${gitDir.slice(root.length + 1)}/wouldfail/${REPORT_FILE}`;
  return /^[A-Za-z0-9._/@+-]{1,200}$/.test(rel) ? rel : null;
}

/** Hook policy values from the base config (R-WD2): rounds clamped to 1..3 (R5). */
export function policyOf(values: ReadonlyMap<string, unknown>): HookPolicy {
  const rounds = values.get("hook.maxRounds");
  const blockOn = values.get("hook.blockOn");
  return {
    maxRounds: typeof rounds === "number" ? Math.min(3, Math.max(1, rounds)) : 1,
    blockOn: blockOn === "fail" ? "fail" : "warn",
    notifyPass: values.get("hook.notifyPass") !== false,
  };
}

export function lockDeps(s: Session, budgetSec: number): LockDeps {
  return {
    now: s.deps.now,
    pid: s.deps.pid,
    isAlive: s.deps.isAlive,
    commandOf: (pid) => processCommand(pid, s.deps.env),
    sleep: s.deps.sleep,
    maxAgeMs: (budgetSec + 60) * 1000,
  };
}

export function readState(dir: string): HookState {
  return parseState(readStateBytes(dir));
}

/** Stores this session's entry (and the repository record) atomically; false when it failed. */
export function writeEntry(
  s: Session,
  state: HookState,
  entry: SessionEntry,
  repo = state.repo,
): boolean {
  const now = s.deps.now();
  const next: HookState = {
    ...state,
    repo,
    sessions: {
      ...state.sessions,
      [s.input.sessionKey]: { ...entry, updatedAt: now, version: VERSION },
    },
  };
  return writeAtomic(s.dir, STATE_FILE, serializeState(next, now));
}

/** The fields that bound the rounds (P8-W1): what a read-back must show unchanged. */
function roundFields(entry: SessionEntry | undefined | null): string {
  return entry === undefined || entry === null
    ? "none"
    : JSON.stringify([
        entry.roundsBlocked,
        entry.lastFingerprint,
        entry.lastAllowed,
        entry.errorBlocked,
        entry.killedBlocked,
        entry.running,
      ]);
}

/**
 * P8-W1: writes the entry and reads it back. True only when the stored entry carries the same
 * round count, fingerprint, block markers and running record, so a state file that cannot be
 * replaced (frozen, a directory, an unwritable mount) can never let the hook block again.
 */
export function saveEntry(
  s: Session,
  state: HookState,
  entry: SessionEntry,
  repo = state.repo,
): boolean {
  if (!writeEntry(s, state, entry, repo)) {
    return false;
  }
  return roundFields(readState(s.dir).sessions[s.input.sessionKey]) === roundFields(entry);
}

export const UNSAVED_NOTICE =
  "wouldfail: NOT MEASURED: the round counter in .git/wouldfail/hook-state.json could not be saved, so the stop was allowed.";

/**
 * The decision to return for `applied` (P8-W1): a block only when its saved round is on disk;
 * otherwise an allow that says why. Allows are saved best-effort.
 */
export function settle(
  s: Session,
  state: HookState,
  applied: { readonly decision: Decision; readonly entry: SessionEntry },
  repo = state.repo,
): Decision {
  const saved = saveEntry(s, state, applied.entry, repo);
  if (applied.decision.action === "block" && !saved) {
    return { action: "allow", notices: [...applied.decision.notices, UNSAVED_NOTICE] };
  }
  return applied.decision;
}

/** A cached allow is trusted only while the report it came from is unchanged (R-PM5). */
export function reportStillMatches(dir: string, outcome: Outcome): boolean {
  if (outcome.reportSha === null) {
    return false;
  }
  const bytes = readReportBytes(dir);
  return bytes !== null && sha256(bytes) === outcome.reportSha;
}

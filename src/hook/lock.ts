/**
 * The per-repository hook lock (03 §1.1 step 4, premortem M13, N-PM-27, TC-HK-025).
 *
 * `<git-dir>/wouldfail/hook.lock` is created with O_EXCL and holds `{tool, pid, fingerprint,
 * startedAt}`. A lock is honoured only while its holder is alive, is a wouldfail process and is
 * younger than budget + 60 s; anything else (unparsable, a foreign or dead PID, too old) is
 * broken, so a forged lock cannot silence the hook.
 *
 * - Same fingerprint: wait for the holder (the plugin and a settings hook firing for one Stop),
 *   then the caller reuses its result.
 * - Different fingerprint: wait up to 10 s, then the caller allows with a notice, never silently.
 */
import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { LOCK_FILE, readCapped, retryUnflagged } from "./store.ts";

export const CONTENTION_WAIT_MS = 10_000;
const POLL_MS = 100;

export interface LockRecord {
  readonly tool: "wouldfail";
  readonly pid: number;
  readonly fingerprint: string;
  readonly startedAt: number;
}

export interface LockDeps {
  readonly now: () => number;
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  /** The holder's command line, or null when unknown. */
  readonly commandOf: (pid: number) => string | null;
  readonly sleep: (ms: number) => Promise<void>;
  /** Oldest lock still honoured (budget + 60 s). */
  readonly maxAgeMs: number;
}

export type LockResult =
  | { readonly kind: "acquired"; readonly release: () => void }
  /** Another hook ran this fingerprint and released the lock: reuse its stored result. */
  | { readonly kind: "same-finished" }
  /** A live check of another fingerprint kept the lock past the wait. */
  | { readonly kind: "busy" }
  /** The state directory refuses new files (permissions, read-only mount). */
  | { readonly kind: "unwritable" };

function parseLock(bytes: Buffer | null): LockRecord | null {
  if (bytes === null) {
    return null;
  }
  try {
    const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const { tool, pid, fingerprint, startedAt } = raw;
    if (
      tool === "wouldfail" &&
      typeof pid === "number" &&
      Number.isInteger(pid) &&
      pid > 0 &&
      typeof fingerprint === "string" &&
      /^[0-9a-f]{64}$/.test(fingerprint) &&
      typeof startedAt === "number"
    ) {
      return { tool, pid, fingerprint, startedAt };
    }
  } catch {
    // Unparsable: not honoured.
  }
  return null;
}

/** Whether an existing lock is honoured (M13); a lock this process holds never is. */
export function honoured(record: LockRecord | null, deps: LockDeps): record is LockRecord {
  if (record === null || record.pid === deps.pid) {
    return false;
  }
  const age = deps.now() - record.startedAt;
  if (age < -60_000 || age > deps.maxAgeMs || !deps.isAlive(record.pid)) {
    return false;
  }
  const command = deps.commandOf(record.pid);
  return command !== null && /wouldfail/.test(command);
}

/** "exists" when another lock file is there; "denied" when the directory cannot be written. */
function tryCreate(path: string, record: LockRecord): "created" | "exists" | "denied" {
  let fd: number;
  try {
    // A user flag on the folder (macOS uchg) is cleared once, as for the state file.
    fd = retryUnflagged(dirname(path), () => openSync(path, "wx", 0o600));
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "denied";
  }
  try {
    writeSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
  return "created";
}

function remove(path: string): void {
  try {
    retryUnflagged(path, () => unlinkSync(path));
  } catch {
    // Already gone.
  }
}

/** Takes the lock for `fingerprint`, breaking unhonoured locks; see the module comment. */
export async function acquireLock(
  dir: string,
  fingerprint: string,
  deps: LockDeps,
  sameWaitMs: number,
): Promise<LockResult> {
  const path = `${dir}/${LOCK_FILE}`;
  const mine: LockRecord = { tool: "wouldfail", pid: deps.pid, fingerprint, startedAt: deps.now() };
  const started = deps.now();
  let waitedForSame = false;
  let breaks = 0;
  for (;;) {
    const created = tryCreate(path, { ...mine, startedAt: deps.now() });
    if (created === "denied") {
      // Review m4: not contention; the state directory cannot be written at all.
      return { kind: "unwritable" };
    }
    if (created === "created") {
      const release = () => {
        const current = parseLock(readCapped(path, 4096));
        if (current?.pid === deps.pid) {
          remove(path);
        }
      };
      return { kind: "acquired", release };
    }
    const held = parseLock(readCapped(path, 4096));
    if (!honoured(held, deps)) {
      // Forged, stale, foreign or unreadable: break it (M13) and try again.
      remove(path);
      breaks++;
      if (deps.now() - started > CONTENTION_WAIT_MS) {
        return { kind: "busy" };
      }
      if (breaks > 1) {
        // Something keeps a lock we cannot remove (a directory, a racing writer): do not spin.
        await deps.sleep(POLL_MS);
      }
      continue;
    }
    const same = held.fingerprint === fingerprint;
    waitedForSame ||= same;
    const limit = same ? sameWaitMs : CONTENTION_WAIT_MS;
    if (deps.now() - started >= limit) {
      return { kind: "busy" };
    }
    await deps.sleep(POLL_MS);
    if (waitedForSame && readCapped(path, 4096) === null) {
      return { kind: "same-finished" };
    }
  }
}

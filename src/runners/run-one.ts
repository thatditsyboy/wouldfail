/**
 * One supervised child run (02 §2.7, SEC-30, SEC-31, SEC-33, R-PM6): spawn in its own group,
 * track its tree in the sampler, enforce the per-run timeout (SIGTERM, 3 s, SIGKILL), stop at
 * once on the global abort (SIGKILL, no grace), then kill whatever the tree left behind: every
 * pid the sampler recorded that is still the same process, and every process carrying this
 * spawn's marker value.
 */
import type { SpawnOutcome, SpawnPort } from "../core/ports.ts";
import {
  killGroupWithGrace,
  type LimitReason,
  type Supervisor,
  TERM_GRACE_MS,
} from "../exec/supervisor.ts";

export interface RunOneInput {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** 0 = no per-run timeout (the baseline uses the deadline and its own cap). */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** The run marker: name per run, value per spawn (R27). */
  readonly marker: { readonly name: string; readonly value: string };
  readonly tailBytes: number;
}

export interface RunOneResult {
  readonly outcome: SpawnOutcome;
  readonly timedOut: boolean;
  readonly resourceLimit: boolean;
  /** Which cap the supervisor stopped the tree at, when `resourceLimit` (Q19, review m3). */
  readonly limit: LimitReason | null;
  readonly aborted: boolean;
}

export interface RunOneDeps {
  readonly spawn: SpawnPort;
  readonly supervisor: Supervisor | null;
  /** Called with the child while it runs (the signal handler kills every live one). */
  readonly onStart?: (kill: () => void) => () => void;
}

/**
 * How long a stopped run may take to go away after its kill (PLAN §3.6.23: the deadline is hard).
 * Past the grace and this settle time, wouldfail stops waiting for the exit and the sweeps: a
 * process stuck exiting (uninterruptible I/O, a huge address space under memory pressure) must
 * not hold the run past its budget. The run-end sweep and the reaper still clean up after it.
 */
export const KILL_SETTLE_MS = 2_000;

const sleep = (ms: number) =>
  new Promise<"late">((resolve) => {
    setTimeout(() => resolve("late"), ms).unref?.();
  });

function forcedOutcome(durationMs: number): SpawnOutcome {
  return {
    status: null,
    signal: "SIGKILL",
    spawnError: null,
    durationMs,
    stdoutTail: Buffer.alloc(0),
    stderrTail: Buffer.alloc(0),
    outputBytes: 0,
    contention: false,
  };
}

export async function runOne(input: RunOneInput, deps: RunOneDeps): Promise<RunOneResult> {
  const startedAt = performance.now();
  const child = deps.spawn.spawn(input.file, input.args, {
    cwd: input.cwd,
    env: input.env,
    tailBytes: input.tailBytes,
    stdin: "ignore",
  });
  let timedOut = false;
  let resourceLimit = false;
  let limit: LimitReason | null = null;
  let aborted = false;
  let stopping: Promise<void> | null = null;
  // Resolves once a stop's grace plus the settle time has passed: the hard bound (§3.6.23).
  let giveUp: () => void = () => undefined;
  const bound = new Promise<"late">((resolve) => {
    giveUp = () => resolve("late");
  });
  const stop = (grace: number) => {
    if (stopping === null) {
      stopping = killGroupWithGrace(child, child.done, grace);
      setTimeout(giveUp, grace + KILL_SETTLE_MS).unref?.();
    }
  };
  const release = deps.onStart?.(() => child.killGroup("SIGKILL")) ?? (() => undefined);
  if (child.pid !== null) {
    deps.supervisor?.track(child.pid, (reason) => {
      resourceLimit = true;
      limit = reason;
      stop(0);
    });
  }
  const timer =
    input.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          stop(TERM_GRACE_MS);
        }, input.timeoutMs)
      : null;
  const onAbort = () => {
    aborted = true;
    stop(0);
  };
  if (input.signal.aborted) {
    onAbort();
  } else {
    input.signal.addEventListener("abort", onAbort, { once: true });
  }
  const first = await Promise.race([child.done, bound]);
  const late = first === "late";
  const outcome = late ? forcedOutcome(Math.round(performance.now() - startedAt)) : first;
  if (timer !== null) {
    clearTimeout(timer);
  }
  input.signal.removeEventListener("abort", onAbort);
  release();
  if (late) {
    // Still not gone after SIGKILL: stop waiting for it; the run-end sweep takes it.
    child.killGroup("SIGKILL");
    child.unref();
  } else {
    await stopping;
  }
  // Leftovers: the group, recorded members that are still the same process, marked processes.
  child.killGroup("SIGKILL");
  const tracked = child.pid === null ? null : (deps.supervisor?.untrackAll(child.pid) ?? null);
  const members = new Map(tracked?.members ?? []);
  // The leader itself has exited (awaited above); only what it left behind needs a lookup.
  if (child.pid !== null) {
    members.delete(child.pid);
  }
  // Review M2: also the runner's own session (it is a session leader) and orphans of its groups.
  const scope =
    child.pid === null
      ? null
      : { sessions: new Set([child.pid]), groups: tracked?.groups ?? new Set([child.pid]) };
  const sweep = deps.supervisor?.sweep(members, input.marker, new Set(), scope);
  // A stopped run's sweep is bounded as well; an unstopped one is not slowed by this.
  await (stopping === null ? sweep : Promise.race([sweep, sleep(KILL_SETTLE_MS)]));
  return { outcome, timedOut, resourceLimit, limit, aborted };
}

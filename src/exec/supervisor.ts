/**
 * The 1 s sampler and the kill paths (SEC-31, SEC-33, premortem M3, M8, m4).
 *
 * - Every tracked child tree is walked each tick: its RSS and process count are checked against
 *   the caps (2 GiB, 512 processes; no `RLIMIT_NPROC`, M8), and every pid it ever held is
 *   recorded with its start key, so a daemon that detaches with a scrubbed environment after
 *   living ≥1 s is still killed at cleanup (M3).
 * - Free disk is sampled each tick, not only between mutants (m4).
 * - Kills: a per-mutant timeout sends SIGTERM to the group, waits 3 s, then SIGKILL, then kills
 *   recorded tree members and marked processes of that spawn. A signal to wouldfail itself
 *   skips the grace (R-PM6).
 */
import type { ProcInfo, ProcTable } from "./procs.ts";
import { treeOf } from "./procs.ts";

export const MEMORY_CAP = 2 * 1024 ** 3;
export const PROCESS_CAP = 512;
export const SAMPLE_MS = 1000;
export const TERM_GRACE_MS = 3000;
export const MIN_FREE_DISK = 1024 ** 3;

export type LimitReason = "memory" | "processes";

interface Tracked {
  readonly root: number;
  readonly onLimit: (reason: LimitReason) => void;
  tripped: boolean;
  /** Every process this tree ever held, by pid, with its start key. */
  readonly members: Map<number, string>;
  /** Every process group a member of this tree led or joined. */
  readonly groups: Set<number>;
}

/**
 * What else a finished run may have left (review M2): processes in the run's own session (the
 * runner is a session leader; Linux only, macOS `ps` reports no session id) and orphans (parent
 * 1) in any process group the tree used. A daemon that leaves the session and the groups before
 * the sampler sees it is the documented limit.
 */
export interface SweepScope {
  readonly sessions: ReadonlySet<number>;
  readonly groups: ReadonlySet<number>;
}

export interface SupervisorOptions {
  readonly table: ProcTable;
  /** Free bytes on the volume of the run roots, or null when unknown. */
  readonly freeDisk?: () => number | null;
  /** Called once when free disk drops under 1 GiB (WF-E308). */
  readonly onDiskLow?: (free: number) => void;
  /** Called with every pid first seen in a tracked tree (the reaper is told). */
  readonly onRecord?: (pid: number, start: string) => void;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly intervalMs?: number;
}

function defaultKill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already, or not ours.
  }
}

export class Supervisor {
  readonly #options: SupervisorOptions;
  readonly #tracked = new Map<number, Tracked>();
  /** Every pid any tree ever held: the cleanup kill list. */
  readonly #recorded = new Map<number, string>();
  #timer: NodeJS.Timeout | null = null;
  #ticking: Promise<void> | null = null;
  #diskLow = false;

  constructor(options: SupervisorOptions) {
    this.#options = options;
  }

  get #kill(): (pid: number, signal: NodeJS.Signals) => void {
    return this.#options.kill ?? defaultKill;
  }

  start(): void {
    if (this.#timer === null) {
      this.#timer = setInterval(() => {
        void this.tick();
      }, this.#options.intervalMs ?? SAMPLE_MS);
      this.#timer.unref();
    }
  }

  stop(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** Starts watching the tree rooted at `root` (a pid that is its own group id). */
  track(root: number, onLimit: (reason: LimitReason) => void): void {
    this.#tracked.set(root, {
      root,
      onLimit,
      tripped: false,
      members: new Map(),
      groups: new Set([root]),
    });
  }

  /** Stops watching `root` and returns every member it ever had (pid → start key). */
  untrack(root: number): ReadonlyMap<number, string> {
    return this.untrackAll(root).members;
  }

  /** As `untrack`, plus the process groups the tree used. */
  untrackAll(root: number): {
    readonly members: ReadonlyMap<number, string>;
    readonly groups: ReadonlySet<number>;
  } {
    const tracked = this.#tracked.get(root);
    this.#tracked.delete(root);
    return { members: tracked?.members ?? new Map(), groups: tracked?.groups ?? new Set([root]) };
  }

  recorded(): ReadonlyMap<number, string> {
    return this.#recorded;
  }

  /** One sample. Overlapping ticks share one run. */
  tick(): Promise<void> {
    this.#ticking ??= this.#sample().finally(() => {
      this.#ticking = null;
    });
    return this.#ticking;
  }

  async #sample(): Promise<void> {
    this.#checkDisk();
    if (this.#tracked.size === 0) {
      return;
    }
    let table: readonly ProcInfo[];
    try {
      table = await this.#options.table.list();
    } catch {
      return;
    }
    for (const tracked of this.#tracked.values()) {
      const tree = treeOf(table, new Set([tracked.root]));
      let rss = 0;
      for (const info of tree) {
        rss += info.rss;
        if (!tracked.members.has(info.pid)) {
          tracked.members.set(info.pid, info.start);
        }
        tracked.groups.add(info.pgid);
        if (!this.#recorded.has(info.pid)) {
          this.#recorded.set(info.pid, info.start);
          this.#options.onRecord?.(info.pid, info.start);
        }
      }
      const reason: LimitReason | null =
        rss > MEMORY_CAP ? "memory" : tree.length > PROCESS_CAP ? "processes" : null;
      if (reason !== null && !tracked.tripped) {
        tracked.tripped = true;
        tracked.onLimit(reason);
      }
    }
  }

  #checkDisk(): void {
    const free = this.#options.freeDisk?.() ?? null;
    if (free !== null && free < MIN_FREE_DISK && !this.#diskLow) {
      this.#diskLow = true;
      this.#options.onDiskLow?.(free);
    }
  }

  /**
   * Kills recorded processes that are still the same process (same start key), plus every
   * process carrying the marker (`value` null: any tree of the run). Never signals `exclude`.
   */
  async sweep(
    members: ReadonlyMap<number, string>,
    marker: { readonly name: string; readonly value: string | null } | null,
    exclude: ReadonlySet<number> = new Set(),
    scope: SweepScope | null = null,
  ): Promise<number[]> {
    const killed: number[] = [];
    const skip = new Set([...exclude, process.pid]);
    if (members.size > 0 || scope !== null) {
      let table: readonly ProcInfo[] = [];
      try {
        table = await this.#options.table.list();
      } catch {
        table = [];
      }
      // Never wouldfail's own group: it is not one the tree created.
      const ownGroup = table.find((info) => info.pid === process.pid)?.pgid ?? -1;
      for (const info of table) {
        const member = members.get(info.pid) === info.start;
        const session = info.sid !== undefined && scope?.sessions.has(info.sid) === true;
        const orphan =
          info.ppid === 1 && info.pgid !== ownGroup && scope?.groups.has(info.pgid) === true;
        if (!skip.has(info.pid) && (member || session || orphan)) {
          this.#kill(info.pid, "SIGKILL");
          killed.push(info.pid);
        }
      }
    }
    if (marker !== null) {
      let marked: readonly number[] = [];
      try {
        marked = await this.#options.table.withMarker(marker.name, marker.value);
      } catch {
        marked = [];
      }
      for (const pid of marked) {
        if (!skip.has(pid)) {
          this.#kill(pid, "SIGKILL");
          killed.push(pid);
        }
      }
    }
    return killed;
  }
}

/**
 * SIGTERM the group, wait up to `graceMs` for `exited`, then SIGKILL (SEC-31). With `graceMs` 0
 * (a signal to wouldfail, R-PM6) it is SIGKILL at once.
 */
export async function killGroupWithGrace(
  child: { killGroup(signal: "SIGTERM" | "SIGKILL"): void },
  exited: Promise<unknown>,
  graceMs: number,
): Promise<void> {
  if (graceMs > 0) {
    child.killGroup("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const graceOver = new Promise<"grace">((resolve) => {
      timer = setTimeout(() => resolve("grace"), graceMs);
    });
    const first = await Promise.race([exited.then(() => "exited" as const), graceOver]);
    clearTimeout(timer);
    if (first === "exited") {
      // The leader is gone; members of its group may not be.
      child.killGroup("SIGKILL");
      return;
    }
  }
  child.killGroup("SIGKILL");
}

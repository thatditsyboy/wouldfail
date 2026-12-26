/**
 * The async process port (premortem M5). The only `child_process` user besides git/exec.ts
 * (02 §5.2). Children run in their own process group, stdin is `/dev/null` unless a pipe is
 * asked for, and stdout/stderr are drained continuously into a bounded tail: a child that prints
 * 200 MB is never blocked, never killed for it, and costs at most `tailBytes` of memory.
 */

import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { CACHE_RECORD_LOST } from "../core/cache-record.ts";
import { CONTENTION_MARKER_MAX, CONTENTION_PATTERN } from "../core/contention.ts";
import type {
  AsyncProcPort,
  ChildHandle,
  ProcResult,
  SpawnOptions,
  SpawnOutcome,
  SpawnPort,
  TreeFs,
} from "../core/ports.ts";

/** How long stdout/stderr may stay open after the child exited (a daemon holding the pipes). */
export const EXIT_DRAIN_MS = 300;

/** Keeps the last `limit` bytes written to it. */
export class Tail {
  readonly #limit: number;
  #chunks: Buffer[] = [];
  #kept = 0;
  /** The last few bytes seen, so a marker split across two chunks is still found. */
  #edge = "";
  total = 0;
  /**
   * A contention marker (`CONTENTION_PATTERN`) appeared anywhere in the output, including bytes
   * the tail later drops. Only this boolean leaves the tail, never the dropped text.
   */
  contention = false;
  /** The same for `CACHE_RECORD_LOST`. */
  cacheRecordLost = false;

  constructor(limit: number) {
    this.#limit = Math.max(0, limit);
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (!this.contention || !this.cacheRecordLost) {
      const text = this.#edge + chunk.toString("latin1");
      this.contention ||= CONTENTION_PATTERN.test(text);
      this.cacheRecordLost ||= text.includes(CACHE_RECORD_LOST);
      this.#edge = text.slice(-(Math.max(CONTENTION_MARKER_MAX, CACHE_RECORD_LOST.length) - 1));
    }
    if (this.#limit === 0) {
      return;
    }
    const piece = chunk.length > this.#limit ? chunk.subarray(chunk.length - this.#limit) : chunk;
    this.#chunks.push(piece);
    this.#kept += piece.length;
    while (this.#kept - (this.#chunks[0]?.length ?? 0) >= this.#limit) {
      this.#kept -= this.#chunks.shift()?.length ?? 0;
    }
  }

  bytes(): Buffer {
    const all = Buffer.concat(this.#chunks);
    const kept = all.length > this.#limit ? all.subarray(all.length - this.#limit) : all;
    if (kept.length === this.total) {
      return kept;
    }
    // TC-SEC-124: a cut tail starts mid-line, maybe mid-token, and the half of a token no longer
    // matches its redaction pattern: drop that partial first line.
    const newline = kept.indexOf(0x0a);
    if (newline === -1) {
      // Nothing complete is left to show: a fixed note, never part of the cut text.
      return CUT_NOTE.subarray(0, this.#limit);
    }
    return kept.subarray(newline + 1);
  }
}

/** What a cut tail with no complete line shows instead of a partial (redaction-unsafe) line. */
export const CUT_NOTE = Buffer.from("[output cut: no complete line]\n");

function signalGroup(
  pid: number | null,
  signal: NodeJS.Signals,
  group: boolean,
  leaderAlive: boolean,
): void {
  if (pid === null) {
    return;
  }
  const send = (target: number) => {
    try {
      process.kill(target, signal);
    } catch {
      // Already gone (ESRCH) or not ours (EPERM): nothing to do.
    }
  };
  if (group) {
    send(-pid);
  }
  // The leader directly too, while it is still ours (not yet reaped, so its pid cannot have been
  // reused): a group signal misses a leader that is no longer in the group.
  if (!group || leaderAlive) {
    send(pid);
  }
}

/** What was seen anywhere in the output, kept or not. */
const seenIn = (stdout: Tail, stderr: Tail) => ({
  contention: stdout.contention || stderr.contention,
  cacheRecordLost: stdout.cacheRecordLost || stderr.cacheRecordLost,
});

/** The real port. */
export const nodeSpawnPort: SpawnPort = {
  spawn(file: string, args: readonly string[], options: SpawnOptions): ChildHandle {
    const started = performance.now();
    const detached = options.detached ?? true;
    const stdout = new Tail(options.tailBytes);
    const stderr = new Tail(options.tailBytes);
    let spawnError: string | null = null;
    const child = nodeSpawn(file, [...args], {
      cwd: options.cwd,
      env: { ...options.env },
      detached,
      shell: false,
      windowsHide: true,
      stdio: [options.stdin === "pipe" ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const pid = child.pid ?? null;
    let exited = false;
    child.on("exit", () => {
      exited = true;
    });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    // A broken stdin pipe (the reader exited) is not an error of ours.
    child.stdin?.on("error", () => undefined);
    const done = new Promise<SpawnOutcome>((resolve) => {
      let settled = false;
      const finish = (status: number | null, signal: string | null) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({
          // A child that never started has no exit status (spawnSync reports null too).
          status: child.pid === undefined ? null : status,
          signal,
          spawnError,
          durationMs: Math.round(performance.now() - started),
          stdoutTail: stdout.bytes(),
          stderrTail: stderr.bytes(),
          outputBytes: stdout.total + stderr.total,
          ...seenIn(stdout, stderr),
        });
      };
      child.on("error", (error: Error) => {
        spawnError = error.message;
        if (pid === null) {
          finish(null, null);
        }
      });
      // `close` waits for the stdio streams too, so the tails are complete. A grandchild that
      // inherited the pipes (a daemon) would hold `close` back forever, so after `exit` the
      // streams get a short drain window and are then cut.
      child.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
        finish(code, signal),
      );
      child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        const timer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code, signal);
        }, EXIT_DRAIN_MS);
        timer.unref();
      });
    });
    return {
      pid,
      done,
      killGroup: (signal) => signalGroup(pid, signal, detached, !exited),
      write: (line) => {
        child.stdin?.write(line);
      },
      closeStdin: () => {
        child.stdin?.end();
      },
      unref: () => {
        child.unref();
        child.stdout?.destroy();
        child.stderr?.destroy();
        (child.stdin as { unref?: () => void } | null)?.unref?.();
      },
    };
  },
};

export interface Captured {
  readonly status: number | null;
  readonly signal: string | null;
  readonly spawnError: string | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly durationMs: number;
  /** True when the child outlived `timeoutMs` and its group was killed. */
  readonly timedOut: boolean;
}

/**
 * Runs a short helper (`ps`, a version probe) to completion with a hard timeout, keeping up to
 * `maxBytes` of each stream. Never a shell.
 */
export async function capture(
  port: SpawnPort,
  file: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly maxBytes?: number;
  },
): Promise<Captured> {
  const child = port.spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    tailBytes: options.maxBytes ?? 16 * 1024 * 1024,
    stdin: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.killGroup("SIGKILL");
  }, options.timeoutMs);
  const outcome = await child.done;
  clearTimeout(timer);
  return {
    status: outcome.status,
    signal: outcome.signal,
    spawnError: outcome.spawnError,
    stdout: outcome.stdoutTail,
    stderr: outcome.stderrTail,
    durationMs: outcome.durationMs,
    timedOut,
  };
}

/**
 * `AsyncProcPort` on `child_process.spawn` (no shell): stdin gets `input`, stdout and stderr are
 * kept up to `maxBuffer` (past it the child is killed, `spawnError` names `maxBuffer`), a timeout
 * or an abort kills the child with SIGKILL.
 */
export const asyncProcPort: AsyncProcPort = {
  run(file, args, options): Promise<ProcResult> {
    const started = performance.now();
    const limit = options.maxBuffer ?? 256 * 1024 * 1024;
    return new Promise((resolve) => {
      let spawnError: string | null = null;
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      const child = nodeSpawn(file, [...args], {
        cwd: options.cwd,
        env: { ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
      const kill = (why: string) => {
        spawnError ??= why;
        child.kill("SIGKILL");
      };
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          kill("maxBuffer exceeded");
          return;
        }
        into.push(chunk);
      };
      child.stdout?.on("data", collect(out));
      child.stderr?.on("data", collect(err));
      const timer =
        options.timeoutMs === undefined
          ? null
          : setTimeout(() => kill("spawn ETIMEDOUT"), options.timeoutMs);
      const onAbort = () => kill("aborted");
      if (options.signal?.aborted === true) {
        onAbort();
      } else {
        options.signal?.addEventListener("abort", onAbort, { once: true });
      }
      child.on("error", (error) => {
        spawnError ??= error.message;
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input ?? "");
      child.on("close", (status, signal) => {
        if (timer !== null) {
          clearTimeout(timer);
        }
        options.signal?.removeEventListener("abort", onAbort);
        resolve({
          // A child that never started has no exit status (spawnSync reports null too).
          status: child.pid === undefined ? null : status,
          signal,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err),
          spawnError,
          durationMs: Math.round(performance.now() - started),
        });
      });
    });
  },
};

/**
 * `fs` with `clearFlags` (watchdog follow-up on state-reset): on macOS and BSD a test may set
 * `uchg` or `uappnd` on what it creates, which blocks unlink even after a chmod. `chflags -h 0`
 * acts on the path itself, never on a link's target. It runs only after a delete failed, so it
 * costs nothing on a normal run. Elsewhere there is nothing an unprivileged user can clear.
 */
export function withFlagClearing(fs: TreeFs, platform: NodeJS.Platform = process.platform): TreeFs {
  if (
    fs.clearFlags !== undefined ||
    !["darwin", "freebsd", "openbsd", "netbsd"].includes(platform)
  ) {
    return fs;
  }
  return {
    ...fs,
    clearFlags(path) {
      spawnSync("/usr/bin/chflags", ["-h", "0", path], { stdio: "ignore", timeout: 5_000 });
    },
  };
}

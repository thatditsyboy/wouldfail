/**
 * IO ports (02 §5.4). Modules receive these instead of touching `node:fs` or `node:child_process`
 * directly, so unit tests can run on in-memory fakes and only e2e touches real processes.
 */

export interface FileStat {
  readonly kind: "file" | "dir" | "symlink" | "other";
  readonly size: number;
  /** POSIX mode bits (`st_mode & 0o7777`). */
  readonly mode: number;
}

export interface FsPort {
  /** File bytes, or `null` when the path does not exist. Never follows a final symlink. */
  readFile(path: string): Buffer | null;
  /** `lstat`, or `null` when the path does not exist. */
  lstat(path: string): FileStat | null;
  /** Canonical absolute path, or `null` when it does not resolve. */
  realpath(path: string): string | null;
  writeFile(path: string, data: Buffer | string): void;
  /** Removes a file, a symlink (never its target) or an empty directory. Missing paths are ignored. */
  remove(path: string): void;
  mkdirp(path: string): void;
  /** Atomic rename within one directory. */
  rename(from: string, to: string): void;
}

export interface ProcResult {
  /** Exit status, or `null` when the process was killed by a signal or failed to start. */
  readonly status: number | null;
  readonly signal: string | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  /** Set when the process could not be started (ENOENT, EACCES, ...). */
  readonly spawnError: string | null;
  readonly durationMs: number;
}

export interface ProcOptions {
  readonly cwd: string;
  /** The complete child environment. Nothing is inherited implicitly. */
  readonly env: Readonly<Record<string, string>>;
  readonly input?: Buffer | string;
  readonly maxBuffer?: number;
  readonly timeoutMs?: number;
}

export interface ProcPort {
  /** Runs `file` with `args` (argv array, never a shell) and waits for it. */
  run(file: string, args: readonly string[], options: ProcOptions): ProcResult;
}

/**
 * The same contract without blocking the event loop, so a signal handler can run while the child
 * works (R-PM6, P4-F3). An aborted `signal` kills the child; the result then has `spawnError`
 * `aborted`. A timeout reports `ETIMEDOUT` and an overflow `maxBuffer`, as `spawnSync` does.
 */
export interface AsyncProcPort {
  run(
    file: string,
    args: readonly string[],
    options: ProcOptions & { readonly signal?: AbortSignal },
  ): Promise<ProcResult>;
}

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Monotonic milliseconds, for durations. */
  monotonic(): number;
}

/**
 * Async process spawning (premortem M5): every runner, helper and reaper child goes through this
 * port so workers run in parallel, the sampler and signal handlers keep running, and output is
 * streamed instead of buffered. There is no `maxBuffer`: output past the tail is discarded while
 * streaming and recorded as `outputBytes`, never turned into a kill.
 */
export interface SpawnOptions {
  readonly cwd: string;
  /** The complete child environment. Nothing is inherited implicitly. */
  readonly env: Readonly<Record<string, string>>;
  /** Bytes of stdout and of stderr kept, from the end (SEC-36: 1 MiB). */
  readonly tailBytes: number;
  /** `ignore` is `/dev/null` (SEC-32); `pipe` keeps a writable stdin (the reaper's lifeline). */
  readonly stdin: "ignore" | "pipe";
  /**
   * Own process group (`detached`, SEC-31). The default is true; only short helpers that must
   * die with wouldfail (none today) would turn it off.
   */
  readonly detached?: boolean;
}

export interface SpawnOutcome {
  /** Exit status, or `null` when killed by a signal or never started. */
  readonly status: number | null;
  readonly signal: string | null;
  /** Set when the process could not be started (ENOENT, EACCES, EAGAIN, ...). */
  readonly spawnError: string | null;
  readonly durationMs: number;
  readonly stdoutTail: Buffer;
  readonly stderrTail: Buffer;
  /** Total bytes the child wrote to stdout and stderr, kept or not. */
  readonly outputBytes: number;
  /** A contention marker appeared anywhere in stdout or stderr (`core/contention.ts`). */
  readonly contention: boolean;
  /** `CACHE_RECORD_LOST` appeared anywhere in stdout or stderr (`core/cache-record.ts`). */
  readonly cacheRecordLost?: boolean;
}

export interface ChildHandle {
  /** The child's pid (also its process group id), or null when it failed to start. */
  readonly pid: number | null;
  readonly done: Promise<SpawnOutcome>;
  /** Sends `signal` to the child's whole process group. Never throws. */
  killGroup(signal: "SIGTERM" | "SIGKILL"): void;
  /** Writes a line to stdin (`stdin: "pipe"` only). */
  write(line: string): void;
  /** Closes stdin (`stdin: "pipe"` only); the child sees EOF. */
  closeStdin(): void;
  /** Lets the parent exit while this child runs (the reaper). */
  unref(): void;
}

export interface SpawnPort {
  spawn(file: string, args: readonly string[], options: SpawnOptions): ChildHandle;
}

/** `lstat` with the fields the sandbox manifest compares (premortem M1). */
export interface TreeStat extends FileStat {
  readonly mtimeMs: number;
  readonly ino: number;
  readonly nlink: number;
}

/**
 * The filesystem operations sandboxes need on top of FsPort (02 §2.5). Nothing here follows a
 * final symlink: `lstatFull`, `readlink` and `remove` act on the link itself.
 */
export interface TreeFs extends FsPort {
  lstatFull(path: string): TreeStat | null;
  /** A copy-on-write clone where the filesystem supports it, a full copy otherwise. Never a hardlink. */
  cloneFile(from: string, to: string): void;
  symlink(target: string, path: string): void;
  readlink(path: string): string | null;
  /** Entry names, unsorted; empty when the path is not a directory. */
  readdir(path: string): string[];
  /** Sets atime and mtime, in whole seconds since the epoch, on the path itself. */
  utimes(path: string, seconds: number): void;
  rmdir(path: string): void;
  chmod(path: string, mode: number): void;
  /** `mkdtemp(prefix)`, mode 0700. */
  mkdtemp(prefix: string): string;
  /** Free bytes for unprivileged users on the volume holding `path`, or null when unknown. */
  freeBytes(path: string): number | null;
  /**
   * Clears the file flags (`chflags 0`, macOS and BSD) of the path itself, never a link's target.
   * Absent, or a no-op where the platform has none a user may clear (a Linux `chattr +i` needs
   * root). Best effort: the caller checks whether the delete then worked.
   */
  clearFlags?(path: string): void;
}

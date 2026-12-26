/**
 * Ports the Action modes run on, so every mode is a function of its inputs and tests drive it
 * with in-memory fakes and the fake GitHub API (06 §1.2 level A, PR tier).
 */
import type { Clock, FsPort, ProcPort } from "../core/ports.ts";
import type { ActionEngine } from "./engine.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** The signals a precheck or analyze step traps (R-PM6; a cancelled job sends them too). */
export type StepSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

/**
 * Process-wide traps for the read-only job's steps (P7-15). While installed, a trapped signal no
 * longer ends the process: `onSignal` records it and the step ends with error results and a
 * non-zero exit. `onFatal` writes error results for an uncaught error or rejection and returns
 * the exit code the entry point exits with.
 */
export interface StepTrap {
  install(handlers: {
    readonly onSignal: (signal: StepSignal) => void;
    readonly onFatal: (error: unknown) => number;
  }): () => void;
}

/** The subset of `fetch` the API client uses. */
export type FetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface ActionIo {
  readonly env: Env;
  readonly fs: FsPort;
  /** The step log (stdout): workflow commands and plain lines. */
  readonly stdout: (text: string) => void;
  /** FR-103 diagnostics (stderr). */
  readonly stderr: (text: string) => void;
  readonly clock: Clock;
  /** Cryptographically random bytes (stop-commands token, output delimiters). */
  readonly randomBytes: (size: number) => Buffer;
  readonly fetch: FetchLike;
  readonly sleep: (ms: number) => Promise<void>;
  /** The engine for `analyze` and `precheck`; report and badge never use it. */
  readonly engine: ActionEngine;
  /** Process port for git (precheck/analyze only). */
  readonly proc?: ProcPort;
  /** Signal and crash traps for precheck and analyze; absent in tests that need none. */
  readonly trap?: StepTrap;
}

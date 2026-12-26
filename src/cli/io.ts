/** What the CLI reads from and writes to; main.ts binds it to the process, tests to buffers. */
import type { ProcPort, TreeFs } from "../core/ports.ts";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fs: TreeFs;
  /** Runs child processes for `init` (git, the package manager); `run` uses its own async port. */
  readonly proc?: ProcPort;
  /** stdin and stdout are both terminals (init's no-flag behaviour, 03 §1.7). */
  readonly interactive?: boolean;
  /** stdout is a terminal (colour, FR-122). */
  readonly isTTY?: boolean;
  /** stderr is a terminal (the DX-7 live counter). */
  readonly stderrTTY?: boolean;
  /**
   * Registers what a SIGINT/SIGTERM/SIGHUP must do before the process exits (R-PM6). Every
   * registration is kept and run, the latest first (P6-W3), so a nested run cannot replace the
   * cleanup of the command around it.
   */
  readonly onInterrupt?: (stop: () => void) => void;
  /** The OS wouldfail runs on; `process.platform` unless a test stubs it (TC-XPL-007). */
  readonly platform?: NodeJS.Platform;
}

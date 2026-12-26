/** Runs the CLI in-process (no build) with captured stdout/stderr, for fast E2E-shaped tests. */
import type { CliIo } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/run-cli.ts";
import { nodeTreeFs } from "../../src/core/fs-port.ts";
import { spawnSyncPort } from "../../src/core/pipeline.ts";

export interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const defaultEnv = (): Env => ({ PATH: process.env["PATH"], HOME: process.env["HOME"] });

function capture(cwd: string, env: Env): { io: CliIo; out: { stdout: string; stderr: string } } {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    io: {
      stdout: (text) => {
        out.stdout += text;
      },
      stderr: (text) => {
        out.stderr += text;
      },
      cwd,
      env,
      fs: nodeTreeFs,
      proc: spawnSyncPort,
    },
  };
}

/** For the synchronous commands; throws if the command loaded a language front end. */
export function runInProcess(
  argv: readonly string[],
  cwd: string,
  env: Env = defaultEnv(),
  override: Partial<CliIo> = {},
): CliRun {
  const { io, out } = capture(cwd, env);
  const code = runCli(argv, { ...io, ...override });
  if (typeof code !== "number") {
    throw new Error(`runInProcess: \`${argv.join(" ")}\` is asynchronous; use runAsync`);
  }
  return { code, stdout: out.stdout, stderr: out.stderr };
}

/** For every command, including `--dry-run` and `doctor --mutants`. */
export async function runAsync(
  argv: readonly string[],
  cwd: string,
  env: Env = defaultEnv(),
  override: Partial<CliIo> = {},
): Promise<CliRun> {
  const { io, out } = capture(cwd, env);
  const code = await runCli(argv, { ...io, ...override });
  return { code, stdout: out.stdout, stderr: out.stderr };
}

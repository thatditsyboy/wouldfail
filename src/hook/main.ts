// Bundle entry dist/hook.mjs: `wouldfail hook claude|codex`. bin/wouldfail.cjs checks the Node
// version, then imports this file for any argv that contains `hook` (never dist/cli.mjs, so a
// no-op or cached Stop loads no engine code: PLAN §3.6.3, TC-HK-045).
//
// fd 1 is written exactly once, at the end, by the envelope (premortem M14, N-PM-29): until then
// any stray write to process.stdout is sent to stderr, and every child gets piped stdio. The
// exit code is always 0 (D10, 03 A2).
import { systemClock } from "../core/fs-port.ts";
import { ignoreSigusr1 } from "../core/no-debugger.ts";
import { MAX_INPUT_BYTES } from "./input.ts";
import { type HookResult, runHook } from "./run.ts";

// P8-W7: the first statement of the bundle (the bin did the same before importing it).
ignoreSigusr1();

const STDIN_TIMEOUT_MS = 10_000;

/** Reads stdin up to MAX_INPUT_BYTES + 1 bytes (enough to refuse an oversized payload). */
function readStdin(): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        process.stdin.pause();
        resolve(Buffer.concat(chunks));
      }
    };
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
    timer.unref();
    process.stdin.on("data", (chunk: Buffer) => {
      if (size <= MAX_INPUT_BYTES) {
        chunks.push(chunk.subarray(0, MAX_INPUT_BYTES + 1 - size));
      }
      size += chunk.length;
      if (size > MAX_INPUT_BYTES) {
        finish();
      }
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const realWrite = process.stdout.write.bind(process.stdout);
// Nothing reaches fd 1 before the envelope: a stray write goes to stderr instead.
Object.defineProperty(process.stdout, "write", {
  configurable: true,
  writable: true,
  value: (chunk: unknown, ...rest: unknown[]) =>
    process.stderr.write(chunk as string, ...(rest as [])),
});

let stop: (() => void) | null = null;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    stop?.();
  });
}

let result: HookResult | null = null;
try {
  result = await runHook({
    argv: process.argv.slice(2),
    stdin: readStdin,
    env: process.env,
    now: () => systemClock.now(),
    monotonic: () => systemClock.monotonic(),
    pid: process.pid,
    stderr: (text) => {
      process.stderr.write(text);
    },
    isAlive,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    loadEngine: () => import("./engine.ts"),
    onInterrupt: (fn) => {
      stop = fn;
    },
  });
} catch {
  result = null;
}
if (result !== null) {
  if (result.stderr !== "") {
    process.stderr.write(result.stderr);
  }
  if (result.stdout !== "") {
    realWrite(result.stdout);
  }
}
process.exitCode = 0;

// wouldfail Claude Code plugin: Stop hook launcher (03b §3.1, 03 §1.5.1, W-17).
//
// It runs the project's own, lockfile-pinned wouldfail (`<project>/node_modules/.bin/wouldfail
// hook claude`) and passes the harness's stdin through unchanged. The rules it keeps:
// - never downloads or installs anything (SEC-58): no npx, no network;
// - always exits 0 and never blocks on its own failures (D10, 03 A2, FR-72);
// - passes exactly `hook claude` and no other argument, so no range, config path or policy flag
//   can reach the hook from here (R-WD2, M7);
// - forwards the binary's stdout only when it is one JSON object of at most MAX_STDOUT_BYTES
//   bytes with known keys (W-30); anything else allows the stop with a one-line notice;
// - kills the binary before the harness timeout (180 s in hooks/hooks.json) and allows the stop.
// - no debugger entry (P8-W7): SIGUSR1 is ignored, the binary runs with `--disable-sigusr1` where
//   this Node has it, `--inspect*`/`--debug*` are stripped from the binary's NODE_OPTIONS, and the
//   launcher refuses to run with its own inspector on.
// The hook logic itself (state, rounds, input validation SEC-57) lives in the CLI, not here.
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import inspector from "node:inspector";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// P8-W7: the first statement. A listener keeps Node from opening the inspector on SIGUSR1.
process.on("SIGUSR1", () => {});

export const HOOK_ARGS = Object.freeze(["hook", "claude"]);
export const MAX_STDOUT_BYTES = 9000;
/** Below the 180 s harness timeout, so the launcher answers before Claude Code gives up. */
export const CHILD_TIMEOUT_MS = 170_000;
const KILL_GRACE_MS = 2000;
const ALLOWED_KEYS = new Set(["decision", "reason", "systemMessage"]);

export const NOTICES = Object.freeze({
  notInstalled:
    "wouldfail: not installed in this project, so the stop was allowed. It is not on npm yet: https://github.com/thatditsyboy/wouldfail#try-it says how to run it; /wouldfail:check explains the setup.",
  noProject: "wouldfail: the project directory is unknown, so the stop was allowed.",
  unsupported: "wouldfail: this platform is not supported by the hook, so the stop was allowed.",
  startFailed: "wouldfail: the hook could not start, so the stop was allowed.",
  timedOut: "wouldfail: the check ran out of time, so the stop was allowed.",
  badOutput: "wouldfail: the hook returned output it could not pass on, so the stop was allowed.",
  crashed: "wouldfail: the hook ended unexpectedly without an answer, so the stop was allowed.",
  debugger:
    "wouldfail: NOT MEASURED: the Node debugger is enabled for the wouldfail plugin, so the check was refused and the stop was allowed. Remove --inspect and --debug flags from NODE_OPTIONS.",
});

const INSPECTOR_FLAG = /^--(inspect|debug)/;

/**
 * NODE_OPTIONS without inspector flags (P8-W7), or undefined when nothing is left.
 * @param {string | undefined} value
 * @returns {string | undefined}
 */
export function withoutInspector(value) {
  if (value === undefined) {
    return undefined;
  }
  const words = value.split(/\s+/).filter((word) => word !== "");
  /** @type {string[]} */
  const kept = [];
  for (let i = 0; i < words.length; i++) {
    const word = /** @type {string} */ (words[i]);
    if (INSPECTOR_FLAG.test(word)) {
      // `--inspect-port 9229`: the value is the next word.
      if (/^--(inspect|debug)-port$/.test(word)) {
        i++;
      }
      continue;
    }
    kept.push(word);
  }
  return kept.length === 0 ? undefined : kept.join(" ");
}

/** True when this launcher runs with the inspector on, or with a flag that turns it on. */
export function inspectorOn() {
  const options = (process.env["NODE_OPTIONS"] ?? "").split(/\s+/);
  return (
    inspector.url() !== undefined ||
    [...process.execArgv, ...options].some((word) => INSPECTOR_FLAG.test(word))
  );
}

/**
 * How to start the binary: through this Node with `--disable-sigusr1` when the binary is the
 * package's `bin/wouldfail.cjs` (the usual npm link), else the binary itself (a package manager's
 * shell shim), whose first line still ignores SIGUSR1.
 * @param {string} bin
 * @returns {{ file: string, args: string[] }}
 */
export function commandFor(bin) {
  let real = bin;
  try {
    real = realpathSync(bin);
  } catch {
    return { file: bin, args: [...HOOK_ARGS] };
  }
  if (!real.endsWith(".cjs")) {
    return { file: bin, args: [...HOOK_ARGS] };
  }
  const flags = process.allowedNodeEnvironmentFlags.has("--disable-sigusr1")
    ? ["--disable-sigusr1"]
    : [];
  return { file: process.execPath, args: [...flags, real, ...HOOK_ARGS] };
}

/**
 * The binary's environment: the harness's, less inspector flags in NODE_OPTIONS.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function childEnv(env) {
  const out = { ...env };
  const options = withoutInspector(env["NODE_OPTIONS"]);
  if (options === undefined) {
    delete out["NODE_OPTIONS"];
  } else {
    out["NODE_OPTIONS"] = options;
  }
  return out;
}

const FORWARDED = Object.freeze(["SIGTERM", "SIGINT", "SIGHUP"]);

/** @param {string} message */
export function noticeJson(message) {
  return JSON.stringify({ systemMessage: message });
}

/**
 * The binary's stdout if it is safe to hand to Claude Code: empty (plain allow), or one JSON
 * object with only known keys and a well-formed block decision. Otherwise null.
 * @param {Buffer} out
 * @returns {string | null}
 */
export function acceptOutput(out) {
  if (out.length > MAX_STDOUT_BYTES) {
    return null;
  }
  const text = out.toString("utf8");
  if (text.trim() === "") {
    return "";
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = /** @type {Record<string, unknown>} */ (parsed);
  if (!Object.keys(record).every((key) => ALLOWED_KEYS.has(key))) {
    return null;
  }
  const { decision, reason, systemMessage } = record;
  const blockOk =
    decision === undefined ||
    (decision === "block" && typeof reason === "string" && reason.length > 0);
  const reasonOk = reason === undefined || decision === "block";
  const messageOk = systemMessage === undefined || typeof systemMessage === "string";
  return blockOk && reasonOk && messageOk ? text : null;
}

/**
 * Where the project's wouldfail binary is, or the notice to print instead.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} platform
 * @returns {{ bin: string } | { notice: string }}
 */
export function locateBinary(env, platform) {
  if (platform === "win32") {
    return { notice: NOTICES.unsupported };
  }
  const project = env["CLAUDE_PROJECT_DIR"];
  if (project === undefined || project === "") {
    return { notice: NOTICES.noProject };
  }
  const bin = join(project, "node_modules", ".bin", "wouldfail");
  try {
    if (statSync(bin).isFile()) {
      return { bin };
    }
  } catch {
    // Missing: fall through to the notice.
  }
  return { notice: NOTICES.notInstalled };
}

/**
 * Runs the binary with the harness's stdin and resolves to what the launcher prints.
 * @param {string} bin
 * @param {{ stdin: NodeJS.ReadableStream, env: NodeJS.ProcessEnv, timeoutMs: number }} io
 * @returns {Promise<string>}
 */
export function runBinary(bin, io) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let timedOut = false;
    const command = commandFor(bin);
    const child = spawn(command.file, command.args, {
      env: childEnv(io.env),
      stdio: ["pipe", "pipe", "inherit"],
    });
    // Review m2: a signal to the launcher reaches the binary, so it never outlives the launcher
    // holding the repository lock.
    /** @type {Array<[string, () => void]>} */
    const forwards = FORWARDED.map((signal) => [
      signal,
      () => child.kill(/** @type {NodeJS.Signals} */ (signal)),
    ]);
    for (const [signal, forward] of forwards) {
      process.on(signal, forward);
    }
    const unforward = () => {
      for (const [signal, forward] of forwards) {
        process.off(signal, forward);
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
    }, io.timeoutMs);
    child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
      // Keep at most one byte past the cap: enough for acceptOutput to refuse an oversize reply.
      if (size <= MAX_STDOUT_BYTES) {
        chunks.push(chunk.subarray(0, MAX_STDOUT_BYTES + 1 - size));
      }
      size += chunk.length;
    });
    // The binary may exit without reading stdin; a broken pipe is not an error here.
    child.stdin.on("error", () => {});
    io.stdin.on("error", () => {});
    io.stdin.pipe(child.stdin);
    child.on("error", () => {
      clearTimeout(timer);
      unforward();
      resolve(noticeJson(NOTICES.startFailed));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      unforward();
      if (timedOut) {
        resolve(noticeJson(NOTICES.timedOut));
        return;
      }
      const out = Buffer.concat(chunks);
      // Review m2: a crash with nothing on stdout is not a silent allow.
      if ((code !== 0 || signal !== null) && out.toString("utf8").trim() === "") {
        resolve(noticeJson(NOTICES.crashed));
        return;
      }
      const accepted = acceptOutput(out);
      resolve(accepted ?? noticeJson(NOTICES.badOutput));
    });
  });
}

/**
 * The launcher. Resolves after writing its answer; never rejects.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<void>}
 */
export async function runHook(options = {}) {
  let out = "";
  try {
    const found = inspectorOn()
      ? { notice: NOTICES.debugger }
      : locateBinary(process.env, process.platform);
    if ("notice" in found) {
      process.stdin.resume();
      out = noticeJson(found.notice);
    } else {
      out = await runBinary(found.bin, {
        stdin: process.stdin,
        env: process.env,
        timeoutMs: options.timeoutMs ?? CHILD_TIMEOUT_MS,
      });
    }
  } catch {
    out = noticeJson(NOTICES.startFailed);
  }
  if (out !== "") {
    process.stdout.write(out);
  }
  process.exitCode = 0;
  process.stdin.destroy();
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.on("uncaughtException", () => {
    process.exitCode = 0;
  });
  await runHook();
}

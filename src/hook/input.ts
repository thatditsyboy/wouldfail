/**
 * The harness's Stop payload (03 §1.1 step 1, SEC-57, TC-HK-026, TC-SEC-063).
 *
 * - at most 1 MiB is read; more, or anything that is not one JSON object, is refused;
 * - `cwd` must be an absolute path to an existing directory; it is never passed to a shell
 *   (every child is spawned with an argv array) and never joined into one;
 * - `session_id` must match `^[A-Za-z0-9-]{1,128}$`, otherwise the state key is `anon`;
 * - `transcript_path` is never opened; `last_assistant_message` is read only for
 *   `wouldfail-equivalent:` claims (03 §2.6).
 */
import type { Harness } from "./argv.ts";

export const MAX_INPUT_BYTES = 1024 * 1024;
const SESSION = /^[A-Za-z0-9-]{1,128}$/;
const MAX_CWD = 4096;
const MAX_MESSAGE = 64 * 1024;

export interface HookInput {
  readonly cwd: string;
  /** `harness:session_id`, or `harness:anon` (SEC-57). */
  readonly sessionKey: string;
  /** `hook_event_name`, when sent. */
  readonly event: string | null;
  readonly stopHookActive: boolean;
  readonly permissionMode: string | null;
  readonly lastAssistantMessage: string | null;
  /** Claude Code's `background_tasks`: how many are running (M13). */
  readonly backgroundTasks: number;
}

export type InputProblem = "too-large" | "malformed" | "bad-cwd";

export type ParsedInput =
  | { readonly ok: true; readonly input: HookInput }
  | { readonly ok: false; readonly problem: InputProblem };

/** How many background tasks a `background_tasks` value describes (an array, count or map). */
function countTasks(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === "object" && value !== null) {
    return Object.keys(value).length;
  }
  return value === true ? 1 : 0;
}

export function parseHookInput(
  bytes: Buffer,
  harness: Harness,
  isDirectory: (path: string) => boolean,
): ParsedInput {
  if (bytes.length > MAX_INPUT_BYTES) {
    return { ok: false, problem: "too-large" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { ok: false, problem: "malformed" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, problem: "malformed" };
  }
  const record = parsed as Record<string, unknown>;
  const cwd = record["cwd"];
  if (
    typeof cwd !== "string" ||
    cwd.length === 0 ||
    cwd.length > MAX_CWD ||
    !cwd.startsWith("/") ||
    cwd.includes("\0") ||
    !isDirectory(cwd)
  ) {
    return { ok: false, problem: "bad-cwd" };
  }
  const session = record["session_id"];
  const message = record["last_assistant_message"];
  const event = record["hook_event_name"];
  const mode = record["permission_mode"];
  return {
    ok: true,
    input: {
      cwd,
      sessionKey: `${harness}:${typeof session === "string" && SESSION.test(session) ? session : "anon"}`,
      event: typeof event === "string" ? event.slice(0, 64) : null,
      stopHookActive: record["stop_hook_active"] === true,
      permissionMode: typeof mode === "string" ? mode.slice(0, 64) : null,
      lastAssistantMessage: typeof message === "string" ? message.slice(-MAX_MESSAGE) : null,
      backgroundTasks: countTasks(record["background_tasks"]),
    },
  };
}

/** 03 §2.6 with R-AG3: the ASCII hyphen is canonical, the em dash is still accepted. */
const CLAIM = /^wouldfail-equivalent:\s*(m\d{1,6})\s*[—-]\s*(.{10,300})$/;

export interface EquivalenceClaim {
  readonly id: string;
  readonly reason: string;
}

/** Claims in the agent's last message, at most 20, first per id. Never a suppression. */
export function parseClaims(message: string | null): EquivalenceClaim[] {
  if (message === null) {
    return [];
  }
  const out = new Map<string, EquivalenceClaim>();
  for (const line of message.split(/\r?\n/)) {
    const match = CLAIM.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined && !out.has(match[1])) {
      out.set(match[1], { id: match[1], reason: match[2].replace(/[^\x20-\x7e -￿]/g, " ") });
    }
    if (out.size >= 20) {
      break;
    }
  }
  return [...out.values()];
}

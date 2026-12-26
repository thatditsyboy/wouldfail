/**
 * The harness envelope (03 §1.2, OQ-07, R-AG2, W-30, premortem M14, N-PM-29).
 *
 * - stdout is empty or exactly one JSON object with keys from {decision, reason, systemMessage};
 *   never `continue`, `stopReason` or `hookSpecificOutput` (v0.1.0);
 * - the serialized object is at most 9,000 bytes and `reason` at most 8,000 characters (SEC-55,
 *   TC-HK-039, N-W30); an oversized message loses whole lines from the end and says how many,
 *   with any open code fence closed, so it is never cut mid-line or mid-escape;
 * - BT-16: a block `reason`, notices included, is at most REASON_BYTES. The agent text is
 *   rendered with `noticeReserve` bytes kept free; notices that do not fit in full are shortened
 *   to their code, never dropped; blocking lines come before WF-W advisories. Every notice line
 *   ends as a sentence;
 * - Claude Code: block → `{decision, reason}` with this run's notices appended to the reason;
 *   allow with notices → `{systemMessage}`; plain allow → nothing.
 * - Codex: block → `{decision, reason}` likewise; allow → nothing on stdout, notices on stderr
 *   (OQ-07; plain text on a Codex Stop stdout is invalid).
 */
import { oneLine } from "../core/errors.ts";
import type { Harness } from "./argv.ts";
import type { Decision } from "./decide.ts";

export const MAX_STDOUT_BYTES = 9000;
/** BT-16 (PLAN §3.6.1): the whole block reason, notices included; equals AGENT_BYTES. */
export const REASON_BYTES = 3500;
export const MAX_REASON_CHARS = 8000;
const MAX_NOTICE_CHARS = 600;
const ALLOWED_KEYS = new Set(["decision", "reason", "systemMessage"]);

export interface Rendered {
  readonly stdout: string;
  readonly stderr: string;
}

/** One notice line: printable, single-line, at most 600 characters, ending as a sentence. */
export function noticeLine(text: string): string {
  const line = oneLine(text).trim();
  if (line.length > MAX_NOTICE_CHARS) {
    return `${line.slice(0, MAX_NOTICE_CHARS - 3)}...`;
  }
  return /[.:)"]$/.test(line) || line === "" ? line : `${line}.`;
}

const ADVISORY = /^wouldfail: notice (WF-[EW]\d{3})\b/;

/** Blocking lines first, then WF-W advisories, each group in its own order. */
function ordered(notices: readonly string[]): string[] {
  const lines = notices.map(noticeLine).filter((l) => l !== "");
  return [...lines.filter((l) => !ADVISORY.test(l)), ...lines.filter((l) => ADVISORY.test(l))];
}

/** A notice shortened to its opening words and where the rest is. */
function shortNotice(line: string): string {
  const words = line.slice(0, 60).replace(/\s+\S*$/, "");
  return `${words}... (details are in last-report.json).`;
}

/** Every advisory code on one line: the form that keeps all codes in the fewest bytes. */
function codesLine(lines: readonly string[]): string[] {
  const codes = lines.map((l) => ADVISORY.exec(l)?.[1]).filter((c) => c !== undefined);
  return codes.length === 0
    ? []
    : [`wouldfail: notices ${codes.join(", ")}: details are in last-report.json.`];
}

/** The shortest form of the whole notice block: blocking lines shortened, codes on one line. */
function shortest(lines: readonly string[]): string[] {
  const blocking = lines.filter((l) => !ADVISORY.test(l));
  return [...blocking.map(shortNotice), ...codesLine(lines.filter((l) => ADVISORY.test(l)))];
}

const textBytes = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * Bytes the agent text must leave free for these notices in their shortest form (BT-16), so the
 * whole reason fits REASON_BYTES; 0 with no notices.
 */
export function noticeReserve(notices: readonly string[]): number {
  const lines = ordered(notices);
  return lines.length === 0 ? 0 : textBytes(`\n\n${shortest(lines).join("\n")}`);
}

/**
 * The notice lines for `budget` bytes: in full when they fit, else advisories shortened from the
 * last one up, then everything in its shortest form. No code is ever dropped.
 */
function fitNotices(lines: readonly string[], budget: number): string[] {
  const fits = (candidate: readonly string[]) => textBytes(candidate.join("\n")) <= budget;
  const out = [...lines];
  for (let i = out.length - 1; i >= 0 && !fits(out); i -= 1) {
    const code = ADVISORY.exec(out[i] as string)?.[1];
    if (code !== undefined) {
      out[i] = `wouldfail: notice ${code}: details are in last-report.json.`;
    }
  }
  return fits(out) ? out : shortest(lines);
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** Fence state after `lines`: the open fence text, or null. */
function openFence(lines: readonly string[]): string | null {
  let open: string | null = null;
  for (const line of lines) {
    const match = /^(`{3,}|~{3,})/.exec(line);
    if (match?.[1] !== undefined) {
      if (open === null) {
        open = match[1];
      } else if (line.trim() === open) {
        open = null;
      }
    }
  }
  return open;
}

/**
 * The largest prefix of `text`'s lines for which `fits` holds, with a count of what was left
 * out and the fence closed if the cut fell inside one. Never splits a line.
 */
export function fitLines(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) {
    return text;
  }
  const lines = text.split("\n");
  const build = (n: number): string => {
    const kept = lines.slice(0, n);
    const fence = openFence(kept);
    const omitted = lines.length - n;
    const tail = [
      ...(fence === null ? [] : [fence]),
      `and ${omitted} more lines; the full report is in last-report.json.`,
    ];
    return [...kept, ...tail].join("\n");
  };
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(build(mid))) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const best = build(lo);
  return fits(best) ? best : "wouldfail: the message was too large to send; see last-report.json.";
}

function noticesText(notices: readonly string[]): string {
  return notices.map(noticeLine).join("\n");
}

function blockObject(reason: string, notices: readonly string[]): Record<string, string> {
  const lines = ordered(notices);
  const kept = fitNotices(lines, REASON_BYTES - textBytes(reason) - 2).join("\n");
  // Only when notices arrived after the agent text was sized: the agent text loses whole lines
  // from its end, so no notice code is lost.
  const room = REASON_BYTES - (lines.length === 0 ? 0 : textBytes(kept) + 2);
  const agent = textBytes(reason) <= room ? reason : fitLines(reason, (c) => textBytes(c) <= room);
  const full = lines.length === 0 ? agent : `${agent}\n\n${kept}`;
  const fitted = fitLines(
    full,
    (c) =>
      textBytes(c) <= REASON_BYTES &&
      c.length <= MAX_REASON_CHARS &&
      bytes({ decision: "block", reason: c }) <= MAX_STDOUT_BYTES,
  );
  return { decision: "block", reason: fitted };
}

function systemMessage(notices: readonly string[]): Record<string, string> {
  const fitted = fitLines(
    noticesText(notices),
    (c) => bytes({ systemMessage: c }) <= MAX_STDOUT_BYTES,
  );
  return { systemMessage: fitted };
}

/** Checks the output contract; anything else is replaced by a plain allow. */
export function validStdout(stdout: string): boolean {
  if (stdout === "") {
    return true;
  }
  if (Buffer.byteLength(stdout, "utf8") > MAX_STDOUT_BYTES) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  if (!Object.keys(record).every((k) => ALLOWED_KEYS.has(k))) {
    return false;
  }
  const { decision, reason, systemMessage: message } = record;
  if (decision !== undefined) {
    return decision === "block" && typeof reason === "string" && reason.length > 0;
  }
  return reason === undefined && (message === undefined || typeof message === "string");
}

export function render(harness: Harness | null, decision: Decision): Rendered {
  const notices = decision.notices.filter((n) => n.trim() !== "");
  let stdout = "";
  let stderr = "";
  if (decision.action === "block" && harness !== null) {
    stdout = JSON.stringify(blockObject(decision.reason, notices));
  } else if (notices.length > 0) {
    if (harness === "claude") {
      stdout = JSON.stringify(systemMessage(notices));
    } else {
      stderr = `${noticesText(notices)}\n`;
    }
  }
  if (!validStdout(stdout)) {
    return {
      stdout: "",
      stderr: `${stderr}wouldfail: the hook output was invalid, so the stop was allowed.\n`,
    };
  }
  return { stdout: stdout === "" ? "" : `${stdout}\n`, stderr };
}

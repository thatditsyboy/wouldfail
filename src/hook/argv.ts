/**
 * The hook's command line (R-WD2, premortem M7, 03 A2). The hook command lives in a file the
 * agent can edit, so nothing on it may steer the base or the policy:
 *
 * - `hook` anywhere in argv makes this hook mode, before anything is parsed, so a bad flag
 *   value elsewhere can never turn into exit 2 (which a Stop hook reads as "keep working");
 * - the harness is the token after `hook` (`claude` or `codex`);
 * - logging flags (`--debug`, `--verbose`, `--quiet`, `--log-format`) are honoured: they only
 *   change stderr;
 * - every other known flag, any range and any config path is dropped with one WF-W206 notice
 *   each (TC-RNG-038), and the check runs exactly as `wouldfail hook <harness>` would;
 * - an unknown flag is WF-E201: the stop is allowed with a one-line notice (TC-HK-011).
 */

import { FLAG_KEYS } from "../config/schema.ts";
import type { LogFormat, Verbosity } from "../core/log.ts";

export type Harness = "claude" | "codex";

export interface HookArgv {
  /** Null when the token after `hook` is missing or not a supported harness. */
  readonly harness: Harness | null;
  /** The token after `hook`, for the notice when it is not supported. */
  readonly rawHarness: string | null;
  /** Inputs ignored with WF-W206, worded for the notice. */
  readonly dropped: readonly string[];
  /** Flags wouldfail does not know (WF-E201). */
  readonly unknown: readonly string[];
  readonly verbosity: Verbosity;
  readonly logFormat: LogFormat;
}

/** Flags with no config key (mirrors cli/flags.ts OTHER_FLAGS; a test keeps them in step). */
export const OTHER_STRING_FLAGS: readonly string[] = Object.freeze([
  "format",
  "output",
  "config",
  "policy-from",
  "progress",
  "schema-version",
  "log-format",
  "context",
  "include-fingerprints",
]);
export const OTHER_BOOLEAN_FLAGS: readonly string[] = Object.freeze([
  "strict-baseline",
  "no-strict-baseline",
  "no-bail",
  "isolate-home",
  "keep-sandbox",
  "dry-run",
  "mutants",
  "issue",
  "agent-minimal",
  "unsupported-platform",
  "verbose",
  "debug",
  "quiet",
  "no-color",
  "demo",
  "help",
  "version",
]);
const SHORT: Readonly<Record<string, string>> = { q: "quiet", h: "help", v: "version" };

function flagTable(): ReadonlyMap<string, "string" | "boolean"> {
  const table = new Map<string, "string" | "boolean">();
  for (const def of FLAG_KEYS) {
    table.set(def.flag?.name ?? def.path, def.type.kind === "boolean" ? "boolean" : "string");
  }
  for (const name of OTHER_STRING_FLAGS) {
    table.set(name, "string");
  }
  for (const name of OTHER_BOOLEAN_FLAGS) {
    table.set(name, "boolean");
  }
  return table;
}

/** Where the `hook` token is: anywhere, except as the value of `--context`; -1 when absent. */
export function hookIndex(argv: readonly string[]): number {
  return argv.findIndex((arg, i) => arg === "hook" && argv[i - 1] !== "--context");
}

/** Hook mode, decided before any parsing: the token `hook` anywhere in argv. */
export function isHookArgv(argv: readonly string[]): boolean {
  return hookIndex(argv) !== -1;
}

/** Printable, short form of an argv token for a notice (it came from an editable file). */
function shown(token: string): string {
  const clean = token.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > 40 ? `${clean.slice(0, 40)}...` : clean;
}

export function parseHookArgv(argv: readonly string[]): HookArgv {
  const table = flagTable();
  const at = hookIndex(argv);
  const next = at === -1 ? undefined : argv[at + 1];
  const rawHarness = next !== undefined && !next.startsWith("-") ? next : null;
  const harness = rawHarness === "claude" || rawHarness === "codex" ? rawHarness : null;
  const dropped: string[] = [];
  const unknown: string[] = [];
  const levels = new Set<string>();
  let logFormat: LogFormat = "text";
  const skip = new Set<number>([at, ...(rawHarness === null ? [] : [at + 1])]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (skip.has(i)) {
      continue;
    }
    if (token === "--") {
      for (const rest of argv.slice(i + 1)) {
        dropped.push(`argument ${JSON.stringify(shown(rest))}`);
      }
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      dropped.push(`range or argument ${JSON.stringify(shown(token))}`);
      continue;
    }
    const long = token.startsWith("--");
    const body = long ? token.slice(2) : token.slice(1);
    const eq = body.indexOf("=");
    const name = long ? (eq === -1 ? body : body.slice(0, eq)) : (SHORT[body] ?? "");
    const kind = table.get(name);
    if (kind === undefined) {
      unknown.push(shown(long ? `--${name}` : token));
      continue;
    }
    let value: string | null = eq === -1 ? null : body.slice(eq + 1);
    if (kind === "string" && value === null) {
      const candidate = argv[i + 1];
      if (candidate !== undefined && !skip.has(i + 1)) {
        value = candidate;
        i++;
      }
    }
    if (name === "debug" || name === "verbose" || name === "quiet") {
      levels.add(name);
      continue;
    }
    if (name === "log-format" && (value === "text" || value === "json")) {
      logFormat = value;
      continue;
    }
    dropped.push(`--${name}`);
  }
  // As the CLI: --debug wins, then --verbose, then --quiet.
  const verbosity: Verbosity = levels.has("debug")
    ? "debug"
    : levels.has("verbose")
      ? "verbose"
      : levels.has("quiet")
        ? "quiet"
        : "normal";
  return { harness, rawHarness, dropped, unknown, verbosity, logFormat };
}

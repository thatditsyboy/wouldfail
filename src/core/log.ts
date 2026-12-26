/**
 * Structured logging (02 §3.3, quality gate Q4). Logs go to stderr only.
 *
 * - quiet: errors only; normal: warnings, notices and phase lines; verbose: + phase details;
 *   debug: + every spawn's argv, the env var names passed, and durations.
 * - `--log-format json` writes NDJSON `{ts, level, event, ...fields}`.
 * - Env var values are never logged (SEC-45): fields carry names only, and the field types do
 *   not admit an env object. Event names are a closed, documented list (LOG_EVENTS).
 */
import {
  type Advisory,
  ERRORS_DOCS_URL,
  formatAdvisory,
  formatError,
  severityOf,
  WouldfailError,
} from "./errors.ts";
import type { Clock } from "./ports.ts";

export type Verbosity = "quiet" | "normal" | "verbose" | "debug";
export type LogFormat = "text" | "json";
export type LogLevel = "error" | "warning" | "notice" | "info" | "verbose" | "debug";

/** Every event name the CLI can emit, with its level. Documented in docs/logging.md. */
export const LOG_EVENTS = {
  "cli.start": { level: "debug", description: "the CLI started: command, argv, Node version" },
  "git.version": { level: "debug", description: "the git version found" },
  "git.spawn": {
    level: "debug",
    description: "one git invocation: argv, env var names, exit status, duration",
  },
  "repo.root": {
    level: "verbose",
    description: "the repository was found: shallow clone, linked worktree",
  },
  "config.loaded": {
    level: "verbose",
    description: "where the effective config came from (`policySource`, file)",
  },
  "range.resolved": {
    level: "verbose",
    description: "the resolved range: kind, base, head, default branch",
  },
  "diff.parsed": {
    level: "verbose",
    description: "changed files, changed lines, untracked files, deleted files",
  },
  "scope.classified": {
    level: "verbose",
    description: "files per role and skipped files per reason",
  },
  "mutate.planned": {
    level: "verbose",
    description:
      "mutants were generated: seed, candidates, selected, reported, files left without a mutant",
  },
  "phase.done": { level: "verbose", description: "a pipeline phase finished, with its duration" },
  diagnostic: {
    level: "error",
    description: "an FR-103 error, warning or notice (JSON format only)",
  },
} as const satisfies Record<string, { level: LogLevel; description: string }>;

export type LogEvent = keyof typeof LOG_EVENTS;
export type LogFieldValue = string | number | boolean | null | readonly string[];
export type LogFields = Readonly<Record<string, LogFieldValue>>;

export interface Logger {
  readonly verbosity: Verbosity;
  readonly format: LogFormat;
  event(event: LogEvent, fields?: LogFields): void;
  error(error: WouldfailError): void;
  advisory(advisory: Advisory): void;
  enabled(level: LogLevel): boolean;
}

const RANK: Record<LogLevel, number> = {
  error: 0,
  warning: 1,
  notice: 1,
  info: 2,
  verbose: 3,
  debug: 4,
};
const THRESHOLD: Record<Verbosity, number> = { quiet: 0, normal: 2, verbose: 3, debug: 4 };

export interface LoggerOptions {
  readonly verbosity: Verbosity;
  readonly format: LogFormat;
  readonly write: (text: string) => void;
  readonly clock: Clock;
}

function textValue(value: LogFieldValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => JSON.stringify(v)).join(",")}]`;
  }
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function createLogger(options: LoggerOptions): Logger {
  const { verbosity, format, write, clock } = options;
  const enabled = (level: LogLevel): boolean => RANK[level] <= THRESHOLD[verbosity];
  const json = (level: LogLevel, event: LogEvent, fields: LogFields): void => {
    const ts = new Date(clock.now()).toISOString();
    write(`${JSON.stringify({ ts, level, event, ...fields })}\n`);
  };
  return {
    verbosity,
    format,
    enabled,
    event(event, fields = {}) {
      const level = LOG_EVENTS[event].level;
      if (!enabled(level)) {
        return;
      }
      if (format === "json") {
        json(level, event, fields);
        return;
      }
      const rendered = Object.entries(fields)
        .map(([key, value]) => `${key}=${textValue(value)}`)
        .join(" ");
      write(`wouldfail: [${level}] ${event}${rendered.length > 0 ? ` ${rendered}` : ""}\n`);
    },
    error(error) {
      if (format === "json") {
        json("error", "diagnostic", {
          code: error.code,
          message: error.message,
          hint: error.hint,
          docs: `${ERRORS_DOCS_URL}#${error.code.toLowerCase()}`,
        });
        return;
      }
      write(formatError(error));
    },
    advisory(advisory) {
      const level = severityOf(advisory.code);
      if (!enabled(level === "error" ? "error" : "warning")) {
        return;
      }
      if (format === "json") {
        json(level, "diagnostic", {
          code: advisory.code,
          message: advisory.message,
          hint: advisory.hint,
          docs: `${ERRORS_DOCS_URL}#${advisory.code.toLowerCase()}`,
        });
        return;
      }
      write(formatAdvisory(advisory));
    },
  };
}

/** A logger that drops everything, for tests and library-style calls. */
export function silentLogger(): Logger {
  return createLogger({
    verbosity: "quiet",
    format: "text",
    write: () => undefined,
    clock: { now: () => 0, monotonic: () => 0 },
  });
}

/**
 * A logger whose every string field, error and advisory passes the run's redactor first
 * (TC-SEC-124): debug events carry argv with test IDs, and an ID can hold a secret.
 */
export function redactingLogger(logger: Logger, redact: (text: string) => string): Logger {
  const clean = (value: LogFieldValue): LogFieldValue =>
    typeof value === "string"
      ? redact(value)
      : Array.isArray(value)
        ? value.map((v) => (typeof v === "string" ? redact(v) : v))
        : value;
  return {
    verbosity: logger.verbosity,
    format: logger.format,
    event: (event, fields) =>
      logger.event(
        event,
        fields === undefined
          ? undefined
          : Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, clean(v)])),
      ),
    error: (error) => logger.error(redactError(error, redact)),
    advisory: (advisory) =>
      logger.advisory({
        ...advisory,
        message: redact(advisory.message),
        hint: redact(advisory.hint),
      }),
    enabled: (level) => logger.enabled(level),
  };
}

function redactError(error: WouldfailError, redact: (text: string) => string): WouldfailError {
  return new WouldfailError(error.code, redact(error.message), redact(error.hint), error.details);
}

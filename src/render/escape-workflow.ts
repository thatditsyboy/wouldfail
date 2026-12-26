/**
 * The workflow-command channel (SEC-15): GitHub annotations and log framing. wouldfail uses no
 * `@actions/*` package, so the encoding below is its own and fuzzed (TC-SEC-105). The encoders are
 * exact inverses of the runner's decoding; `workflowCommand` also applies SEC-13 and the caps, so
 * a value can never smuggle a second command onto a new line.
 */
import { CAPS, cap, neutralizeCommands, sanitize } from "./escape.ts";

/** Message data: `%`, `\r`, `\n` (the runner's escapeData). */
export function encodeMessage(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** Property values: also `:` and `,` (the runner's escapeProperty). */
export function encodeProperty(text: string): string {
  return encodeMessage(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export type AnnotationLevel = "error" | "warning" | "notice";

export interface AnnotationProperties {
  readonly file?: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly title?: string;
}

/**
 * `::warning file=<f>,line=<n>,title=<t>::<message>`. Every value is sanitised (no control
 * character survives, so the command stays on one line) and capped, then encoded.
 */
export function workflowCommand(
  level: AnnotationLevel,
  properties: AnnotationProperties,
  message: string,
  maxMessage: number = CAPS.message,
): string {
  const props: string[] = [];
  if (properties.file !== undefined) {
    props.push(
      `file=${encodeProperty(cap(sanitize(properties.file, "workflow-command"), CAPS.path))}`,
    );
  }
  for (const key of ["line", "endLine"] as const) {
    const value = properties[key];
    if (value !== undefined && Number.isSafeInteger(value) && value > 0) {
      props.push(`${key}=${value}`);
    }
  }
  if (properties.title !== undefined) {
    props.push(
      `title=${encodeProperty(cap(sanitize(properties.title, "workflow-command"), CAPS.name))}`,
    );
  }
  const body = encodeMessage(cap(sanitize(message, "workflow-command"), maxMessage));
  return `::${level}${props.length === 0 ? "" : ` ${props.join(",")}`}::${body}`;
}

const TOKEN = /^[0-9a-f]{32,64}$/;

/** `::stop-commands::<token>`: nothing after it is parsed as a command until the resume line. */
export function stopCommandsLine(token: string): string {
  if (!TOKEN.test(token)) {
    throw new RangeError("stop-commands: the token must be 32 to 64 lowercase hex characters");
  }
  return `::stop-commands::${token}`;
}

/** `::<token>::`, which turns command processing back on. */
export function resumeCommandsLine(token: string): string {
  stopCommandsLine(token);
  return `::${token}::`;
}

/** `::group::<name>` and `::endgroup::` around a collapsed block of plain lines. */
export function groupStartLine(name: string): string {
  return `::group::${encodeMessage(cap(sanitize(name, "workflow-command"), 100))}`;
}

export const GROUP_END_LINE = "::endgroup::";

/** A plain log line that can never be read as a command (`neutralizeCommands`, SEC-15). */
export function plainLogLine(text: string): string {
  return neutralizeCommands(text);
}

/**
 * Frames text that must be shown in the job log but may hold commands (child output, agent
 * feedback): `::stop-commands::<token>` ... `::<token>::` (SEC-15). The token is 32 hex chars
 * from the caller's CSPRNG and is never given to a child process.
 */
export function framedLog(text: string, token: string): string {
  if (!TOKEN.test(token)) {
    throw new RangeError("framedLog: the token must be 32 to 64 lowercase hex characters");
  }
  // The text cannot end the frame early: a line equal to the resume command is shown escaped.
  const resume = `::${token}::`;
  const body = text
    .split("\n")
    .map((line) => (line.trim() === resume ? `\\u{3A}${line.trim().slice(1)}` : line))
    .join("\n");
  return `::stop-commands::${token}\n${body}\n${resume}\n`;
}

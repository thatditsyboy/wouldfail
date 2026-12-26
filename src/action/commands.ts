/**
 * Workflow commands, step outputs and the job summary (SEC-15, FR-65, FR-66, premortem m8).
 *
 * In analyze, `::stop-commands::<token>` is the first line printed, before any child process
 * starts, so nothing a test prints (`::add-mask::`, `::error file=...`, `::stop-commands::`) is
 * honoured (N-PM-36, TC-SEC-012). wouldfail's own commands are queued while children may run and
 * are printed only after `::<token>::` resumes processing, when no child is left. The token is
 * random and never passed to a child (child envs are allowlists).
 *
 * Outputs go to `$GITHUB_OUTPUT` with a random heredoc delimiter, so no value can end its own
 * entry early; values are single-line by construction anyway.
 */
import { WouldfailError } from "../core/errors.ts";
import type { FsPort } from "../core/ports.ts";
import {
  GROUP_END_LINE,
  groupStartLine,
  plainLogLine,
  resumeCommandsLine,
  stopCommandsLine,
  workflowCommand,
} from "../render/escape-workflow.ts";
import type { Env } from "./io.ts";

export type AnnotationLevel = "notice" | "warning" | "error";

export interface Annotation {
  readonly level: AnnotationLevel;
  readonly file: string;
  readonly line: number;
  readonly title: string;
  readonly message: string;
}

export class WorkflowLog {
  private token: string | null = null;
  private readonly queued: string[] = [];
  private readonly write: (text: string) => void;
  private readonly random: (size: number) => Buffer;

  constructor(write: (text: string) => void, random: (size: number) => Buffer) {
    this.write = write;
    this.random = random;
  }

  /** Stops command processing until `resume()`. Must be the first line a mode prints. */
  stopCommands(): void {
    if (this.token === null) {
      this.token = this.random(24).toString("hex");
      this.write(`${stopCommandsLine(this.token)}\n`);
    }
  }

  /** Resumes command processing and prints every queued command. */
  resume(): void {
    if (this.token !== null) {
      this.write(`${resumeCommandsLine(this.token)}\n`);
      this.token = null;
    }
    for (const line of this.queued.splice(0)) {
      this.write(line);
    }
  }

  private command(line: string): void {
    if (this.token === null) {
      this.write(line);
    } else {
      this.queued.push(line);
    }
  }

  /** A plain log line (never parsed as a command: it cannot start with `::`). */
  info(text: string): void {
    this.write(`${plainLogLine(text)}\n`);
  }

  notice(message: string, title = "wouldfail"): void {
    this.command(`${workflowCommand("notice", { title }, message, 1000)}\n`);
  }

  warning(message: string, title = "wouldfail"): void {
    this.command(`${workflowCommand("warning", { title }, message, 1000)}\n`);
  }

  annotate(annotation: Annotation): void {
    const line = Math.max(1, Math.trunc(annotation.line));
    const props = { file: annotation.file, line, title: annotation.title };
    this.command(`${workflowCommand(annotation.level, props, annotation.message, 300)}\n`);
  }

  /** A collapsed log group; `body` lines are plain text. */
  group(name: string, body: string): void {
    this.command(`${groupStartLine(name)}\n`);
    const lines = body.split("\n").map((line) => `${plainLogLine(line)}\n`);
    for (const line of lines) {
      this.command(line);
    }
    this.command(`${GROUP_END_LINE}\n`);
  }
}

function append(fs: FsPort, path: string, text: string): void {
  const before = fs.readFile(path);
  fs.writeFile(path, Buffer.concat([before ?? Buffer.alloc(0), Buffer.from(text, "utf8")]));
}

function runnerFile(env: Env, name: "GITHUB_OUTPUT" | "GITHUB_STEP_SUMMARY"): string | null {
  const path = env[name];
  return path?.startsWith("/") === true ? path : null;
}

/** Appends `name=value` pairs to `$GITHUB_OUTPUT` (no-op outside a runner). */
export function writeOutputs(
  env: Env,
  fs: FsPort,
  random: (size: number) => Buffer,
  outputs: ReadonlyArray<readonly [string, string]>,
): void {
  const path = runnerFile(env, "GITHUB_OUTPUT");
  if (path === null) {
    return;
  }
  let text = "";
  for (const [name, value] of outputs) {
    if (!/^[a-z][a-z-]*$/.test(name) || /[\r\n]/.test(value)) {
      throw new WouldfailError("WF-E401", `internal error: bad output ${name}`);
    }
    const delimiter = `wouldfail_${random(16).toString("hex")}`;
    text += `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
  }
  append(fs, path, text);
}

/** Appends Markdown to `$GITHUB_STEP_SUMMARY` (no-op outside a runner). */
export function writeSummary(env: Env, fs: FsPort, markdown: string): void {
  const path = runnerFile(env, "GITHUB_STEP_SUMMARY");
  if (path !== null) {
    append(fs, path, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  }
}

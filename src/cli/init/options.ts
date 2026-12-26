/**
 * `wouldfail init` argument parsing (R17, TC-INI-026, TC-INI-027). init has its own flag table
 * (flags.ts INIT_FLAGS), so `init --config` is a boolean while `run --config <path>` is not, and
 * any flag outside R17's list is WF-E201. Agent names are validated here, before any IO.
 */
import { parseArgs } from "node:util";
import { editDistance } from "../../config/validate.ts";
import { WouldfailError } from "../../core/errors.ts";
import { INIT_FLAGS } from "../flags.ts";
import { type Agent, resolveAgents } from "./agents.ts";

export interface InitOptions {
  readonly help: boolean;
  readonly github: boolean;
  readonly badge: boolean;
  readonly agents: readonly Agent[];
  readonly config: boolean;
  readonly project: boolean;
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly noInstall: boolean;
}

type ParseOptions = NonNullable<Parameters<typeof parseArgs>[0]>["options"];

function initParseOptions(): ParseOptions {
  const options: Record<
    string,
    { type: "string" | "boolean"; multiple?: boolean; short?: string }
  > = { help: { type: "boolean", short: "h" } };
  for (const flag of INIT_FLAGS) {
    options[flag.name] = { type: flag.type, ...(flag.multiple === true ? { multiple: true } : {}) };
  }
  return options;
}

function unknownFlag(argv: readonly string[]): string | undefined {
  const known = new Set(["--help", "-h", ...INIT_FLAGS.map((f) => `--${f.name}`)]);
  return argv.find((arg) => arg.startsWith("-") && !known.has(arg.split("=")[0] ?? arg));
}

function usageError(error: unknown, argv: readonly string[]): WouldfailError {
  const unknown = unknownFlag(argv)?.split("=")[0];
  if (unknown === "--claude") {
    return new WouldfailError("WF-E201", "init has no --claude flag", "use `--agent claude`");
  }
  if (unknown !== undefined) {
    const close = INIT_FLAGS.map((f) => `--${f.name}`).find((c) => editDistance(unknown, c) <= 2);
    return new WouldfailError(
      "WF-E201",
      `unknown init flag ${unknown}`,
      close === undefined
        ? "run `wouldfail init --help` to see every init flag"
        : `did you mean \`${close}\`?`,
    );
  }
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
  return new WouldfailError("WF-E201", message.replace(/\. To specify a positional.*$/, ""));
}

/** Parses the arguments after `init` (the `init` token itself already removed). */
export function parseInitArgs(argv: readonly string[]): InitOptions {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: initParseOptions(),
    });
  } catch (error: unknown) {
    throw usageError(error, argv);
  }
  const values = parsed.values as Readonly<Record<string, boolean | string[] | undefined>>;
  const extra = parsed.positionals[0];
  if (extra !== undefined) {
    throw new WouldfailError(
      "WF-E201",
      `init takes no arguments (got ${JSON.stringify(extra)})`,
      "run `wouldfail init --help` to see every init flag",
    );
  }
  const flag = (name: string): boolean => values[name] === true;
  const agentValues = values["agent"];
  const help = flag("help");
  const agents = Array.isArray(agentValues) && !help ? resolveAgents(agentValues) : [];
  if (flag("project") && !help && !agents.includes("claude")) {
    throw new WouldfailError(
      "WF-E201",
      "--project applies only to --agent claude",
      "pass `--agent claude --project`, or drop `--project`",
    );
  }
  return {
    help,
    github: flag("github"),
    badge: flag("badge"),
    agents,
    config: flag("config"),
    project: flag("project"),
    force: flag("force"),
    dryRun: flag("dry-run"),
    noInstall: flag("no-install"),
  };
}

/** True when the options ask init to set anything up. */
export function hasAction(options: InitOptions): boolean {
  return options.github || options.badge || options.config || options.agents.length > 0;
}

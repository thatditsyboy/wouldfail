import { parseArgs } from "node:util";
import { editDistance } from "../config/validate.ts";
import { WouldfailError } from "../core/errors.ts";
import type { LogFormat, Verbosity } from "../core/log.ts";
import type { Context } from "../core/types.ts";
import { allFlags, type CliFlag, COMMANDS } from "./flags.ts";
import { type InitOptions, parseInitArgs } from "./init/options.ts";

export type FlagValues = Readonly<Record<string, string | boolean | readonly string[] | undefined>>;

export interface RunOptions {
  readonly range: string | null;
  readonly flags: FlagValues;
  readonly context: Context;
  readonly verbosity: Verbosity;
  readonly logFormat: LogFormat;
  readonly configPath: string | null;
  readonly policyFrom: string | null;
  readonly noStrictBaseline: boolean;
}

export type CliCommand =
  | { readonly kind: "version" }
  | { readonly kind: "help" }
  | { readonly kind: "run" | "doctor"; readonly options: RunOptions }
  | { readonly kind: "schema"; readonly name: string | undefined }
  | { readonly kind: "hook"; readonly harness: string | undefined }
  | { readonly kind: "init"; readonly options: InitOptions }
  | { readonly kind: "report-path" }
  | { readonly kind: "demo"; readonly verbose: boolean };

const FLAGS: readonly CliFlag[] = allFlags();

function parseOptions(): NonNullable<Parameters<typeof parseArgs>[0]>["options"] {
  const options: Record<
    string,
    { type: "string" | "boolean"; short?: string; multiple?: boolean }
  > = {};
  for (const flag of FLAGS) {
    options[flag.name] = {
      type: flag.type,
      ...(flag.short === undefined ? {} : { short: flag.short }),
      ...(flag.multiple === true ? { multiple: true } : {}),
    };
  }
  return options;
}

/** Closest known flag within edit distance 2, if any. */
export function suggestFlag(flag: string): string | undefined {
  let best: { flag: string; distance: number } | undefined;
  for (const candidate of FLAGS.filter((f) => f.hidden !== true).map((f) => `--${f.name}`)) {
    const distance = editDistance(flag.split("=")[0] ?? flag, candidate);
    if (distance <= 2 && (best === undefined || distance < best.distance)) {
      best = { flag: candidate, distance };
    }
  }
  return best?.flag;
}

function toUsageError(error: unknown, argv: readonly string[]): WouldfailError {
  const known = new Set(
    FLAGS.flatMap((f) => [`--${f.name}`, ...(f.short === undefined ? [] : [`-${f.short}`])]),
  );
  const unknown = argv.find(
    (arg) => arg.startsWith("-") && arg !== "--" && !known.has(arg.split("=")[0] ?? arg),
  );
  if (unknown !== undefined) {
    const suggestion = suggestFlag(unknown);
    const fix =
      suggestion === undefined
        ? "run `wouldfail --help` to see every flag"
        : `did you mean \`${suggestion}\`?`;
    return new WouldfailError("WF-E201", `unknown flag ${unknown.split("=")[0] ?? unknown}`, fix);
  }
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
  return new WouldfailError("WF-E201", message.replace(/\. To specify a positional.*$/, ""));
}

function checkClosedValues(values: FlagValues): void {
  for (const flag of FLAGS) {
    const value = values[flag.name];
    if (flag.values !== undefined && typeof value === "string" && !flag.values.includes(value)) {
      throw new WouldfailError(
        "WF-E201",
        `--${flag.name} must be one of ${flag.values.join(", ")} (got ${JSON.stringify(value)})`,
      );
    }
  }
}

function verbosityOf(values: FlagValues): Verbosity {
  if (values["debug"] === true) {
    return "debug";
  }
  if (values["verbose"] === true) {
    return "verbose";
  }
  return values["quiet"] === true ? "quiet" : "normal";
}

function runOptions(values: FlagValues, range: string | null): RunOptions {
  const str = (name: string): string | null => {
    const value = values[name];
    return typeof value === "string" ? value : null;
  };
  return {
    range,
    flags: values,
    context: (str("context") ?? "cli") as Context,
    verbosity: verbosityOf(values),
    logFormat: (str("log-format") ?? "text") as LogFormat,
    configPath: str("config"),
    policyFrom: str("policy-from"),
    noStrictBaseline: values["no-strict-baseline"] === true,
  };
}

const COMMAND_NAMES: ReadonlySet<string> = new Set(COMMANDS.map((c) => c.name));

/** Flags that only change how output looks; every command accepts them. */
const OUTPUT_FLAGS: readonly string[] = ["debug", "quiet", "log-format", "no-color"];

/**
 * Review m7: `demo`, `report-path` and `schema` take no range and no run flags, so anything extra
 * is a mistake to report (WF-E201), not to drop.
 */
function onlyThese(
  command: string,
  values: FlagValues,
  allowed: readonly string[],
  positionals: readonly string[],
  maxPositionals: number,
): void {
  const flag = Object.keys(values).find((name) => !allowed.includes(name));
  if (flag !== undefined) {
    throw new WouldfailError("WF-E201", `\`${command}\` does not take --${flag}`);
  }
  const extra = positionals[maxPositionals];
  if (extra !== undefined) {
    throw new WouldfailError(
      "WF-E201",
      `unexpected argument ${JSON.stringify(extra)}; \`${command}\` takes ${maxPositionals === 0 ? "no arguments" : "one argument"}`,
    );
  }
}

/** Parses argv (strict). Unknown flags, bad closed values and extra positionals are WF-E201. */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  // init has its own flag table (R17): `init --config` is a boolean, `run --config` takes a path.
  const initAt = argv.findIndex((arg) => !arg.startsWith("-"));
  if (initAt !== -1 && argv[initAt] === "init") {
    return { kind: "init", options: parseInitArgs(argv.filter((_, i) => i !== initAt)) };
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: parseOptions(),
    });
  } catch (error: unknown) {
    throw toUsageError(error, argv);
  }
  const values = parsed.values as FlagValues;
  if (values["help"] === true) {
    return { kind: "help" };
  }
  if (values["version"] === true) {
    return { kind: "version" };
  }
  checkClosedValues(values);
  const [first, ...rest] = parsed.positionals;
  const command = first !== undefined && COMMAND_NAMES.has(first) ? first : "run";
  const args = command === "run" && first !== "run" ? parsed.positionals : rest;
  if (command === "help") {
    // Review dm4: `wouldfail help` is the help, never a range; like the other commands without a
    // range, it refuses extra input.
    onlyThese("help", values, OUTPUT_FLAGS, args, 0);
    return { kind: "help" };
  }
  if (values["demo"] === true || command === "demo") {
    onlyThese(
      "demo",
      values,
      ["demo", "verbose", ...OUTPUT_FLAGS],
      command === "demo" ? args : parsed.positionals,
      0,
    );
    return { kind: "demo", verbose: values["verbose"] === true };
  }
  if (command === "report-path") {
    onlyThese("report-path", values, OUTPUT_FLAGS, args, 0);
    return { kind: "report-path" };
  }
  if (command === "schema") {
    onlyThese("schema", values, OUTPUT_FLAGS, args, 1);
    return { kind: "schema", name: args[0] };
  }
  if (command === "hook") {
    return { kind: "hook", harness: args[0] };
  }
  if (args.length > 1) {
    throw new WouldfailError(
      "WF-E201",
      `unexpected argument ${JSON.stringify(args[1])}; pass at most one range`,
    );
  }
  return {
    kind: command === "doctor" ? "doctor" : "run",
    options: runOptions(values, args[0] ?? null),
  };
}

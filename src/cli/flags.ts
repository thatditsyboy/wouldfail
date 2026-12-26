/**
 * The CLI flag table (02 §3.3, PRD §6.2). Config-backed flags come from config/schema.ts (one
 * declaration per key); the flags below have no config key. Help text and docs/cli.md are
 * generated from these two sources only (W-39).
 */
import { FLAG_KEYS } from "../config/schema.ts";

export interface CliFlag {
  readonly name: string;
  readonly short?: string;
  readonly type: "string" | "boolean";
  readonly multiple?: boolean;
  /** Allowed values for string flags with a closed set. */
  readonly values?: readonly string[];
  readonly placeholder?: string;
  readonly description: string;
  /** Internal flags (used by the hook) are accepted but not listed in help. */
  readonly hidden?: boolean;
}

export const COMMANDS = Object.freeze([
  {
    name: "run",
    usage: "wouldfail [run] [range] [flags]",
    description: "run a check (the default command)",
  },
  {
    name: "doctor",
    usage: "wouldfail doctor [range] [--mutants] [--issue]",
    description:
      "show the range, the policy, the test runner per package and which changed files are in scope; --mutants also lists the mutants; --issue prints a redacted block for a bug report; runs no tests",
  },
  {
    name: "demo",
    usage: "wouldfail demo",
    description: "offline bundled example (alias: wouldfail --demo)",
  },
  {
    name: "init",
    usage: "wouldfail init [init flags]",
    description: "write CI and agent setup (see Init flags below)",
  },
  {
    name: "hook",
    usage: "wouldfail hook <harness>",
    description: "the Claude Code Stop hook (`hook claude`); always exits 0",
  },
  {
    name: "schema",
    usage: "wouldfail schema <report|config>",
    description: "print a JSON Schema",
  },
  {
    name: "report-path",
    usage: "wouldfail report-path",
    description: "print where the last local report is (<git-dir>/wouldfail/last-report.json)",
  },
  {
    name: "help",
    usage: "wouldfail help",
    description: "print this help (same as --help)",
  },
] as const);

export const OTHER_FLAGS: readonly CliFlag[] = Object.freeze([
  {
    name: "format",
    type: "string",
    values: ["pretty", "json", "agent", "markdown"],
    placeholder: "pretty|json|agent|markdown",
    description: "report format on stdout",
  },
  {
    name: "output",
    type: "string",
    placeholder: "path",
    description: "also write the JSON report to this file",
  },
  {
    name: "config",
    type: "string",
    placeholder: "path",
    description: "read the config from this file instead of discovering it",
  },
  {
    name: "policy-from",
    type: "string",
    placeholder: "ref",
    description:
      "read the config from this git ref (the base ref is the default in hook and Action mode)",
  },
  {
    name: "strict-baseline",
    type: "boolean",
    description: "run the baseline twice and stop when the runs disagree (the default, R10)",
  },
  {
    name: "no-strict-baseline",
    type: "boolean",
    description: "run the baseline once (local CLI only, R10)",
  },
  {
    name: "no-bail",
    type: "boolean",
    description:
      "run every selected test for every mutant and record all failures (slower; for studies)",
  },
  {
    name: "isolate-home",
    type: "boolean",
    description: "give tests a temporary HOME, XDG dirs and TMPDIR",
  },
  {
    name: "keep-sandbox",
    type: "boolean",
    description: "keep the sandboxes and print where they are",
  },
  { name: "dry-run", type: "boolean", description: "list the mutants that would run; run nothing" },
  { name: "mutants", type: "boolean", description: "doctor: also list the mutants that would run" },
  {
    name: "issue",
    type: "boolean",
    description: "doctor: print a redacted, paste-ready block for a bug report",
  },
  {
    name: "agent-minimal",
    type: "boolean",
    description: "with --format agent: leave out every string taken from the repository",
  },
  {
    name: "unsupported-platform",
    type: "boolean",
    description: "run on an unsupported platform anyway",
  },
  {
    name: "progress",
    type: "string",
    values: ["auto", "plain", "off"],
    placeholder: "auto|plain|off",
    description:
      "the pretty report's estimate line and counter on stderr: auto (a live counter on a terminal), plain (a line per quarter), off",
  },
  {
    name: "schema-version",
    type: "string",
    values: ["1"],
    placeholder: "1",
    description: "report schema version",
  },
  {
    name: "verbose",
    type: "boolean",
    description: "log phases, runners, interpreter, sandbox root and counts",
  },
  {
    name: "debug",
    type: "boolean",
    description: "also log every spawned command, the env var names passed and durations",
  },
  { name: "quiet", short: "q", type: "boolean", description: "print errors only" },
  {
    name: "log-format",
    type: "string",
    values: ["text", "json"],
    placeholder: "text|json",
    description: "log format on stderr (json = NDJSON)",
  },
  { name: "no-color", type: "boolean", description: "no ANSI colour (also when NO_COLOR is set)" },
  { name: "demo", type: "boolean", description: "same as `wouldfail demo`" },
  { name: "help", short: "h", type: "boolean", description: "print this help" },
  { name: "version", short: "v", type: "boolean", description: "print the version" },
  {
    name: "context",
    type: "string",
    values: ["cli", "hook", "action"],
    description: "calling context",
    hidden: true,
  },
  {
    name: "include-fingerprints",
    type: "string",
    description: "mutants to force-include",
    hidden: true,
  },
]);

/**
 * `wouldfail init` flags (R17): exactly these, parsed with their own table, so `init --config`
 * is a boolean here while the run command's `--config <path>` takes a value.
 */
export const INIT_FLAGS: readonly CliFlag[] = Object.freeze([
  {
    name: "github",
    type: "boolean",
    description: "write .github/workflows/wouldfail.yml (pull-request check)",
  },
  {
    name: "badge",
    type: "boolean",
    description: "write .github/workflows/wouldfail-badge.yml and print the README badge snippet",
  },
  {
    name: "agent",
    type: "string",
    multiple: true,
    placeholder: "list",
    description:
      "agent setup, comma-separated: claude, codex (Skill and AGENTS.md), skill, agents-md, or all",
  },
  {
    name: "config",
    type: "boolean",
    description: "write a commented wouldfail.config.json",
  },
  {
    name: "project",
    type: "boolean",
    description: "claude: write the committed .claude/settings.json instead of settings.local.json",
  },
  { name: "force", type: "boolean", description: "overwrite files that already exist" },
  {
    name: "dry-run",
    type: "boolean",
    description: "print what would change; write and install nothing",
  },
  {
    name: "no-install",
    type: "boolean",
    description:
      "do not add wouldfail as a devDependency (no network); print the install command instead",
  },
]);

/** Every flag, config-backed first, as parseArgs options and for help. */
export function allFlags(): CliFlag[] {
  const fromSchema: CliFlag[] = FLAG_KEYS.map((def) => ({
    name: def.flag?.name ?? def.path,
    type: def.type.kind === "boolean" ? "boolean" : "string",
    ...(def.flag?.repeatable === true ? { multiple: true } : {}),
    ...(def.flag?.placeholder === undefined ? {} : { placeholder: def.flag.placeholder }),
    description: `${def.description} (config: \`${def.path}\`)`,
  }));
  return [...fromSchema, ...OTHER_FLAGS];
}

/**
 * Help text, generated from the command list, the config schema and the CLI flag table
 * (02 §3.3, FR-92, W-39). docs/cli.md is rendered from the same function, so they cannot drift.
 */
import { VERSION } from "../core/version.ts";
import { allFlags, type CliFlag, COMMANDS, INIT_FLAGS } from "./flags.ts";

const EXAMPLES = [
  ["wouldfail", "check everything changed since the default branch, including uncommitted work"],
  ["wouldfail main...HEAD --format json", "check a branch's commits and print the JSON report"],
  ["wouldfail doctor", "show what would be checked, without running any test"],
] as const;

function flagLabel(flag: {
  name: string;
  short?: string;
  placeholder?: string;
  type: string;
}): string {
  const short = flag.short === undefined ? "    " : `-${flag.short}, `;
  const value = flag.type === "string" ? ` <${flag.placeholder ?? "value"}>` : "";
  return `${short}--${flag.name}${value}`;
}

/** The flags section, one line per visible flag. Shared with docs/cli.md. */
export function flagLines(list: readonly CliFlag[] = allFlags()): string[] {
  const flags = list.filter((f) => f.hidden !== true);
  const width = Math.max(...flags.map((f) => flagLabel(f).length)) + 2;
  return flags.map(
    (f) =>
      `  ${flagLabel(f).padEnd(width)}${f.multiple === true ? "(repeatable) " : ""}${f.description}`,
  );
}

export function helpText(version: string = VERSION): string {
  const commandWidth = Math.max(...COMMANDS.map((c) => c.usage.length)) + 2;
  return [
    `wouldfail ${version}`,
    "",
    "Find the changed lines no test would catch, and the tests a PR weakened, before you merge.",
    "",
    "Usage:",
    ...COMMANDS.map((c) => `  ${c.usage.padEnd(commandWidth)}${c.description}`),
    "",
    "A range is `A...B` (merge base of A and B to B), `A..B` (A to B) or `A` (merge base of A and",
    "HEAD to the working tree). With no range: merge base of the default branch to the working",
    "tree, including uncommitted and untracked files.",
    "",
    "Flags:",
    ...flagLines(),
    "",
    "Init flags (`wouldfail init`):",
    ...flagLines(INIT_FLAGS),
    "",
    "Examples:",
    ...EXAMPLES.map(([cmd, what]) => `  ${cmd}\n      ${what}`),
    "",
    "Agent hook: `wouldfail hook claude` is the Claude Code Stop hook `wouldfail init --agent claude`",
    "installs. It checks the agent's change when the agent stops, sends it back with what its tests",
    "missed (once by default), and always exits 0.",
    "Codex: Skill and AGENTS.md; hook support planned for v0.1.x.",
    "",
    "`wouldfail demo` runs the bundled example; doctor shows what a run would check, and",
    "`--dry-run` lists the mutants.",
    "",
    "Docs: https://github.com/thatditsyboy/wouldfail#readme",
    "",
  ].join("\n");
}

/** `wouldfail init --help`: the R17 flags and nothing else (TC-INI-027). */
export function initHelpText(): string {
  return [
    "Usage: wouldfail init [flags]",
    "",
    "Writes CI and agent setup. Prints every file it writes; never overwrites a file without",
    "`--force`. Agent setup first adds wouldfail as an exact devDependency.",
    "",
    "Flags:",
    ...flagLines(INIT_FLAGS),
    "",
    "Examples:",
    "  wouldfail init --github --badge",
    "  wouldfail init --agent claude,skill --dry-run",
    "",
  ].join("\n");
}

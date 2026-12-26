/**
 * Agent setup files for `init --agent` (03 §1.5.1, §1.5.2, §1.5.7, §1.7, R-AG5, R-AG8, SEC-59,
 * TC-INI-006..012). The texts are the files in integrations/, embedded byte for byte:
 * - claude: the Stop hook merged into `.claude/settings.local.json`, or `.claude/settings.json`
 *   with `--project` (printed with a warning, because committed hooks run for everyone);
 * - codex: the Skill (`.agents/skills/wouldfail/`) and the AGENTS.md block only (OD-3, PLAN
 *   §3.6.30): the Codex Stop hook is planned for v0.1.x, so `.codex/hooks.json` is not written;
 * - skill: `.agents/skills/wouldfail/`, and `.claude/skills/wouldfail/` only with claude;
 * - agents-md: the marked block in AGENTS.md.
 */
import { joinRepo } from "../../core/paths.ts";
import type { FsPort } from "../../core/ports.ts";
import type { Agent } from "./agents.ts";
import { EMBEDDED_FILES, type EmbeddedPath } from "./embedded.ts";
import { inspect, type Planner, planMerge, planReplace } from "./files.ts";
import { formatJson, mergeAgentsMd, mergeHookFile, stopGroup } from "./merge.ts";

export const CLAUDE_TEMPLATE: EmbeddedPath = "integrations/claude-settings/settings.local.json";
/** The Codex hook template stays in the tree for v0.1.x (OD-3); init does not write it. */
export const CODEX_TEMPLATE: EmbeddedPath = "integrations/codex/hooks.json";
export const CODEX_NOTE = "Codex: Skill and AGENTS.md; hook support planned for v0.1.x.";
const SKILL_PREFIX = "integrations/skill/wouldfail/";

export interface AgentContext {
  readonly fs: FsPort;
  readonly root: string;
  readonly force: boolean;
  readonly project: boolean;
  readonly home: string | null;
}

export interface Messages {
  readonly warnings: string[];
  readonly notes: string[];
}

/** Skill files as `[relative path inside the skill dir, text]`. */
export function skillFiles(): Array<readonly [string, string]> {
  return Object.entries(EMBEDDED_FILES)
    .filter(([path]) => path.startsWith(SKILL_PREFIX))
    .map(([path, text]) => [path.slice(SKILL_PREFIX.length), text] as const);
}

function enablesPlugin(text: string | null): boolean {
  if (text === null) {
    return false;
  }
  try {
    const plugins = (JSON.parse(text) as { enabledPlugins?: unknown }).enabledPlugins;
    return (
      typeof plugins === "object" &&
      plugins !== null &&
      Object.entries(plugins).some(([name, on]) => name.startsWith("wouldfail@") && on === true)
    );
  } catch {
    return false;
  }
}

/** R-AG8: is the wouldfail Claude Code plugin enabled in this repo's or the user's settings? */
function pluginEnabled(ctx: AgentContext): boolean {
  const repoTexts = [".claude/settings.json", ".claude/settings.local.json"].map((rel) => {
    const found = inspect(ctx.fs, ctx.root, rel);
    return found.kind === "file" ? found.text : null;
  });
  const user =
    ctx.home?.startsWith("/") === true
      ? (ctx.fs.readFile(joinRepo(ctx.home, ".claude/settings.json"))?.toString("utf8") ?? null)
      : null;
  return [...repoTexts, user].some(enablesPlugin);
}

function planClaude(planner: Planner, ctx: AgentContext, out: Messages): void {
  const path = ctx.project ? ".claude/settings.json" : ".claude/settings.local.json";
  const result = planMerge(planner, ctx, path, (existing) =>
    mergeHookFile(existing, EMBEDDED_FILES[CLAUDE_TEMPLATE]),
  );
  if (ctx.project && result?.kind === "write") {
    out.warnings.push(
      ".claude/settings.json is committed: this Stop hook will run for everyone who opens the " +
        "repository, including `claude -p` and SDK sessions, which show no trust prompt. " +
        "For a team, prefer each person running `wouldfail init --agent claude` (local settings).",
    );
    out.notes.push(
      `Added to "hooks.Stop" in ${path}:`,
      "",
      ...formatJson(stopGroup(EMBEDDED_FILES[CLAUDE_TEMPLATE]))
        .split("\n")
        .map((line) => `  ${line}`),
      "",
    );
  }
}

/** Plans every selected agent's files; returns warnings and notes to print. */
export function planAgents(
  planner: Planner,
  ctx: AgentContext,
  agents: readonly Agent[],
): Messages {
  const out: Messages = { warnings: [], notes: [] };
  const claude = agents.includes("claude");
  if (claude) {
    planClaude(planner, ctx, out);
  }
  // OD-3: Codex gets the Skill and the AGENTS.md block; its hook is planned for v0.1.x.
  const codex = agents.includes("codex");
  if (codex) {
    out.notes.push(CODEX_NOTE);
  }
  if (agents.includes("skill") || codex) {
    const dirs = [".agents/skills/wouldfail", ...(claude ? [".claude/skills/wouldfail"] : [])];
    for (const dir of dirs) {
      for (const [rel, text] of skillFiles()) {
        planReplace(planner, ctx, `${dir}/${rel}`, text);
      }
    }
  }
  if (agents.includes("agents-md") || codex) {
    planMerge(planner, ctx, "AGENTS.md", (existing) =>
      mergeAgentsMd(existing, EMBEDDED_FILES["integrations/agents-md/AGENTS.md"]),
    );
  }
  if (claude && pluginEnabled(ctx)) {
    out.warnings.push(
      "the wouldfail Claude Code plugin is enabled as well: its Stop hook and this one both fire " +
        "(one evaluation runs, the other waits). Keep either the plugin or the settings hook.",
    );
    if (agents.includes("skill")) {
      out.warnings.push(
        "the plugin already provides the wouldfail skill (/wouldfail:check); " +
          ".claude/skills/wouldfail/ adds a second copy. Keep one.",
      );
    }
  }
  return out;
}

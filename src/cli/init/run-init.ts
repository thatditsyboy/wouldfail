/**
 * `wouldfail init` (R17, R24, FR-91, 03 §1.7, TC-INI-001..027). Plans every file first (pure,
 * read-only), refuses before writing anything when one target is unsafe or cannot be merged,
 * then installs wouldfail as an exact devDependency (agent setup only; skipped by `--no-install`
 * and `--dry-run`), then writes. Every path printed is repo-relative (R13). A file that exists is
 * never overwritten without `--force`: it is skipped with a message and the exit code stays 0.
 */
import { WouldfailError } from "../../core/errors.ts";
import { NO_DEFAULT_BRANCH, NO_DEFAULT_BRANCH_FIX } from "../../core/hook-scope.ts";
import { declaresJsRunner, plugNPlay, plugNPlayMessage } from "../../core/plug-n-play.ts";
import type { FsPort, ProcPort } from "../../core/ports.ts";
import { safeWrite } from "../../core/safe-fs.ts";
import { initHelpText } from "../help.ts";
import { planAgents } from "./agent-files.ts";
import { type CiSetup, planCiSetup } from "./ci-setup.ts";
import { CONFIG_PATH, configText } from "./config.ts";
import { renderDiff } from "./diff.ts";
import { inspect, type Outcome, type PlannedFile, type Planner, planReplace } from "./files.ts";
import {
  type ActionPin,
  BADGE_WORKFLOW_PATH,
  badgeSnippet,
  devPinWarning,
  githubNotes,
  renderBadgeWorkflow,
  renderWorkflow,
  WORKFLOW_PATH,
} from "./github.ts";
import { type InstallPlan, installEnv, planInstall } from "./install.ts";
import { hasAction, type InitOptions } from "./options.ts";
import { type RepoFacts, readRepoFacts } from "./repo.ts";

export interface InitDeps {
  readonly fs: FsPort;
  readonly proc: ProcPort;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly isTty: boolean;
  readonly version: string;
  readonly pin: ActionPin | null;
}

interface InitPlan extends Planner {
  readonly facts: RepoFacts;
  readonly warnings: string[];
  readonly notes: string[][];
  readonly install: InstallPlan | null;
  /** The workflows' install steps (DX-2), when `--github` or `--badge` writes a workflow. */
  ciSetup: CiSetup | null;
}

const INSTALL_TIMEOUT_MS = 600_000;

function planGithub(plan: InitPlan, options: InitOptions, deps: InitDeps): void {
  const ctx = { fs: deps.fs, root: plan.facts.root, force: options.force };
  if (options.github || options.badge) {
    if (deps.pin === null) {
      plan.warnings.push(devPinWarning(deps.version));
    }
  }
  if (options.github || options.badge) {
    plan.ciSetup = planCiSetup(deps.fs, plan.facts.root);
  }
  if (options.github) {
    planReplace(plan, ctx, WORKFLOW_PATH, renderWorkflow(deps.pin, deps.version, plan.ciSetup));
    plan.notes.push(githubNotes(plan.facts));
  }
  if (options.badge) {
    let branch = plan.facts.defaultBranch;
    if (branch === null) {
      branch = "main";
      plan.warnings.push(
        `no default branch found; ${BADGE_WORKFLOW_PATH} runs on pushes to main. Edit \`branches:\` if that is wrong`,
      );
    }
    planReplace(
      plan,
      ctx,
      BADGE_WORKFLOW_PATH,
      renderBadgeWorkflow(deps.pin, deps.version, branch, plan.ciSetup),
    );
    plan.notes.push(badgeSnippet(plan.facts));
  }
}

function planConfig(plan: InitPlan, options: InitOptions, deps: InitDeps): void {
  const pyproject = inspect(deps.fs, plan.facts.root, "pyproject.toml");
  if (pyproject.kind === "file" && /^\s*\[\s*tool\.wouldfail\s*[\].]/m.test(pyproject.text)) {
    plan.refusals.push(
      `${CONFIG_PATH}: pyproject.toml already has [tool.wouldfail]; two config files are an error (WF-E205)`,
    );
    return;
  }
  planReplace(
    plan,
    { fs: deps.fs, root: plan.facts.root, force: options.force },
    CONFIG_PATH,
    configText(deps.version),
  );
}

function buildPlan(options: InitOptions, deps: InitDeps): InitPlan {
  const facts = readRepoFacts(deps.proc, deps.cwd, deps.env);
  const plan: InitPlan = {
    facts,
    files: [],
    refusals: [],
    warnings: [],
    notes: [],
    install: null,
    ciSetup: null,
  };
  if (!facts.inGit) {
    plan.warnings.push("not inside a git repository: files are written to the current directory");
  }
  planGithub(plan, options, deps);
  if (options.config) {
    planConfig(plan, options, deps);
  }
  if (options.agents.length === 0) {
    return plan;
  }
  const agentContext = {
    fs: deps.fs,
    root: facts.root,
    force: options.force,
    project: options.project,
    home: deps.env["HOME"] ?? null,
  };
  const messages = planAgents(plan, agentContext, options.agents);
  plan.warnings.push(...messages.warnings);
  // TC-RNG-034 (h), OQ-16, P8-12: the hook cannot check anything without a default branch; say
  // so now, with the hook's own words.
  if (options.agents.includes("claude") && facts.inGit && facts.hookDefaultBranch === null) {
    plan.warnings.push(
      `${NO_DEFAULT_BRANCH}, so the agent hook cannot check changes until one exists. Fix: ${NO_DEFAULT_BRANCH_FIX}`,
    );
  }
  if (messages.notes.length > 0) {
    plan.notes.push(messages.notes);
  }
  return { ...plan, install: planInstall(deps.fs, facts.root, deps.version) };
}

const LABELS: Readonly<Record<Outcome, readonly [string, string]>> = {
  create: ["created", "would create"],
  update: ["updated", "would update"],
  unchanged: ["unchanged", "unchanged"],
  exists: ["skipped", "would skip"],
};

function fileLine(file: PlannedFile, dryRun: boolean): string {
  const label = LABELS[file.outcome][dryRun ? 1 : 0];
  const why = file.outcome === "exists" ? " (it exists; pass --force to overwrite)" : "";
  return `  ${label.padEnd(13)}${file.path}${why}`;
}

function dryRunLines(plan: InitPlan): string[] {
  const out: string[] = [];
  for (const file of plan.files) {
    if (file.outcome === "create" || file.outcome === "update") {
      out.push("", `${file.path}:`, ...renderDiff(file.before, file.after));
    }
  }
  return out;
}

function installCommand(install: InstallPlan): string {
  return install.argv.join(" ");
}

/** package.json's version until the first release sets a real one. */
const UNPUBLISHED_VERSION = "0.0.0";
const UNPUBLISHED_FIX =
  "do not install a package with that name; see https://github.com/thatditsyboy/wouldfail#try-it";

/** Runs the package manager (the only network use, R24), or says why it did not. */
function runInstall(plan: InitPlan, options: InitOptions, deps: InitDeps): string[] {
  if (options.agents.length === 0) {
    return [];
  }
  const install = plan.install;
  // Before the first release the name on npm is not ours, so init never installs or suggests it.
  if (deps.version === UNPUBLISHED_VERSION && (install === null || install.existing === null)) {
    if (options.dryRun || options.noInstall || install === null) {
      return [`wouldfail is not on npm yet, so nothing was installed. ${UNPUBLISHED_FIX}`];
    }
    throw new WouldfailError(
      "WF-E201",
      "wouldfail is not on npm yet, so init cannot install it; nothing was written",
      UNPUBLISHED_FIX,
    );
  }
  const spec = `wouldfail@${deps.version}`;
  if (install === null) {
    return [
      `No package.json at the repository root. The hooks run the locally installed wouldfail, so add ${spec} as an exact devDependency (for example \`npm i -D -E ${spec}\`) once the repository has a package.json.`,
    ];
  }
  const command = installCommand(install);
  if (install.existing !== null) {
    const { section, spec: kept } = install.existing;
    return [
      `wouldfail is already in package.json (${section}: ${JSON.stringify(kept)}); kept as it is, nothing installed.`,
    ];
  }
  if (options.dryRun) {
    return [`Would run: ${command}`];
  }
  if (options.noInstall) {
    return [`Not installed (--no-install). Run this before the agent hooks can work: ${command}`];
  }
  deps.stdout(`Installing ${spec} as an exact devDependency: ${command}\n`);
  const [file, ...args] = install.argv;
  const result = deps.proc.run(file, args, {
    cwd: plan.facts.root,
    env: installEnv(deps.env),
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (result.status !== 0 || result.spawnError !== null) {
    const how =
      result.spawnError === null ? `exited ${result.status ?? result.signal}` : "could not start";
    throw new WouldfailError(
      "WF-E201",
      `\`${command}\` ${how}; nothing was written`,
      `run \`${command}\` yourself to see why, then re-run init with \`--no-install\``,
    );
  }
  return [];
}

function writeFiles(plan: InitPlan, deps: InitDeps): void {
  for (const file of plan.files) {
    if (file.outcome !== "create" && file.outcome !== "update") {
      continue;
    }
    if (!safeWrite(deps.fs, plan.facts.root, file.path, Buffer.from(file.after, "utf8"))) {
      throw new WouldfailError(
        "WF-E201",
        `cannot write ${file.path} safely (a parent is not a real directory)`,
        "remove the symlink or file in the way, then re-run `wouldfail init`",
      );
    }
  }
}

function localSettingsNote(plan: InitPlan): string[] {
  const created = plan.files.some(
    (f) => f.path === ".claude/settings.local.json" && f.outcome === "create",
  );
  return created
    ? [
        "Keep .claude/settings.local.json out of git (it is personal); add it to .gitignore if needed.",
      ]
    : [];
}

function report(
  plan: InitPlan,
  options: InitOptions,
  deps: InitDeps,
  installLines: string[],
): void {
  const header = options.dryRun
    ? "wouldfail init --dry-run: nothing was written or installed."
    : "wouldfail init:";
  const blocks = [
    [header, ...plan.files.map((f) => fileLine(f, options.dryRun))],
    ...(options.dryRun ? [dryRunLines(plan).slice(1)] : []),
    ...plan.notes,
    [...installLines, ...localSettingsNote(plan)],
  ].filter((block) => block.length > 0);
  deps.stdout(`${blocks.map((block) => block.join("\n")).join("\n\n")}\n`);
}

/** Runs `wouldfail init`; returns the exit code. Usage and safety errors throw WF-E201. */
/** Agents whose setup writes a hook that runs the root's node_modules/.bin/wouldfail. */
const HOOK_AGENTS: ReadonlySet<string> = new Set(["claude"]);

export function runInit(options: InitOptions, deps: InitDeps): number {
  if (options.help || (!hasAction(options) && deps.isTty)) {
    deps.stdout(initHelpText());
    return 0;
  }
  if (!hasAction(options)) {
    throw new WouldfailError(
      "WF-E201",
      "init needs at least one of --github, --badge, --agent <list> or --config",
      "for example `wouldfail init --github` or `wouldfail init --agent claude`; `wouldfail init --help` lists every init flag",
    );
  }
  const plan = buildPlan(options, deps);
  // WF-E333: under Plug'n'Play at the root, init stops before writing anything when it would
  // write an agent hook (its command runs the root's node_modules/.bin/wouldfail, which is not
  // there, so the hook could never start), or when the root itself declares vitest or jest (its
  // runner cannot be found). Without a hook, Python-only and workspace roots go on.
  const pnp = plugNPlay(deps.fs, plan.facts.root);
  if (pnp !== null && options.agents.some((agent) => HOOK_AGENTS.has(agent))) {
    throw new WouldfailError(
      "WF-E333",
      `${plugNPlayMessage(pnp)}; the agent hook would run node_modules/.bin/wouldfail, which is not there, so nothing was written`,
      `${pnp.fix}, then re-run \`wouldfail init\`; or run \`wouldfail init\` without \`--agent\`, as the CLI and the Action still work here`,
    );
  }
  if (pnp !== null && declaresJsRunner(deps.fs, plan.facts.root)) {
    throw new WouldfailError(
      "WF-E333",
      `${plugNPlayMessage(pnp)}; nothing was written`,
      `${pnp.fix}, then re-run \`wouldfail init\``,
    );
  }
  if (plan.refusals.length > 0) {
    throw new WouldfailError(
      "WF-E201",
      `init refused, nothing was written: ${plan.refusals.join("; ")}`,
      "fix or move the file named above, then re-run `wouldfail init`",
    );
  }
  for (const warning of plan.warnings) {
    deps.stderr(`wouldfail: warning: ${warning}\n`);
  }
  if (plan.ciSetup !== null) {
    // DX-2: the plan, before anything is installed or written.
    deps.stdout(`CI install steps: ${plan.ciSetup.summary}\n`);
  }
  const installLines = runInstall(plan, options, deps);
  if (!options.dryRun) {
    writeFiles(plan, deps);
  }
  report(plan, options, deps, installLines);
  return 0;
}

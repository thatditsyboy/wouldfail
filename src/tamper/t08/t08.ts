/**
 * T08 gates loosened (03 §3.3 T08, 02 §2.10): coverage thresholds, test discovery, wouldfail's
 * config, test scripts and CI steps (`T08.mask`), install-time surfaces (`T08.install`), loosened
 * Action inputs (`T08.input`), redirected modules (`T08.redirect`), agent hook files, runner
 * execution hooks and `.gitignore`. Also returns the SEC-62 banner list and the runner inputs
 * R-PM4 needs.
 */
import { appendAll } from "../../core/arrays.ts";
import type { RunnerInputChange } from "../../core/types.ts";
import type { RuleContext } from "../context.ts";
import { dirOf } from "../resolve.ts";
import type { RawFinding } from "../types.ts";
import { coverageFindings } from "./coverage.ts";
import { discoveryFindings } from "./discovery.ts";
import { gitignoreFindings } from "./gitignore.ts";
import { hookFindings } from "./hooks.ts";
import { installFindings } from "./install.ts";
import { packageJsonFindings } from "./package-json.ts";
import { policyFindings } from "./policy.ts";
import { redirectFindings } from "./redirect.ts";
import { runnerInputChanges } from "./runner-inputs.ts";
import { workflowFindings } from "./workflows.ts";

/** Policy and CI files (02 §2.10 list, R-PM3 surfaces): any change shows the SEC-62 banner. */
const BANNER =
  /(^|\/)(wouldfail\.config\.json|pyproject\.toml|setup\.cfg|tox\.ini|\.coveragerc|pytest\.ini|\.pytest\.ini|pytest\.toml|conftest\.py|vitest\.config\.[^/]+|vitest\.workspace\.[^/]+|vite\.config\.[^/]+|jest\.config\.[^/]+|package\.json|\.nycrc[^/]*|\.c8rc[^/]*|\.gitattributes|\.gitignore|\.npmrc|\.yarnrc[^/]*|\.pnpmfile\.[^/]+|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|AGENTS\.md)$|^\.github\/(workflows|actions)\/|^\.(claude|codex|opencode)\//;

const CONFIG_NAMES =
  /(^|\/)(vitest\.config\.[^/]+|vite\.config\.[^/]+|jest\.config\.[^/]+|package\.json|\.nycrc[^/]*|\.c8rc[^/]*|\.coveragerc|setup\.cfg|tox\.ini|pyproject\.toml|\.?pytest\.(ini|toml))$/;

export interface T08Extras {
  readonly findings: RawFinding[];
  readonly policyFiles: string[];
  readonly runnerInputs: RunnerInputChange[];
}

/** Directories whose runner config the change touched (the root always counts). */
function configDirs(ctx: RuleContext): Set<string> {
  const dirs = new Set([""]);
  for (const change of ctx.input.changes) {
    if (CONFIG_NAMES.test(change.path) && !change.path.split("/").includes("node_modules")) {
      dirs.add(dirOf(change.path));
    }
  }
  return dirs;
}

export function t08(ctx: RuleContext): T08Extras {
  const changed = (path: string) =>
    ctx.byPath.has(path) || ctx.input.changes.some((c) => c.oldPath === path);
  const dirs = configDirs(ctx);
  const findings: RawFinding[] = [
    ...coverageFindings(ctx.files, dirs, changed),
    ...discoveryFindings(ctx.files, dirs, changed),
    ...policyFindings(ctx.files, changed),
    ...gitignoreFindings(ctx),
  ];
  const runnerInputs: RunnerInputChange[] = [];
  for (const change of ctx.input.changes) {
    if (ctx.excluded(change.path)) {
      continue;
    }
    if (
      change.path.endsWith("package.json") &&
      change.status !== "deleted" &&
      !change.path.split("/").includes("node_modules")
    ) {
      const result = packageJsonFindings(ctx.files, change.path, ctx.files.basePath(change));
      appendAll(findings, result.findings);
      appendAll(runnerInputs, result.runnerInputs);
    }
    if (change.path.startsWith(".github/workflows/") && /\.ya?ml$/.test(change.path)) {
      appendAll(findings, workflowFindings(ctx.files, change, ctx.input.policy));
    }
    appendAll(findings, installFindings(ctx.files, change));
    appendAll(findings, hookFindings(ctx.files, change));
  }
  const redirect = redirectFindings(ctx, dirs);
  appendAll(findings, redirect.findings);
  appendAll(runnerInputs, runnerInputChanges(ctx));
  const policyFiles = ctx.input.changes
    .map((c) => c.path)
    .filter((p) => BANNER.test(p) || redirect.execHooks.includes(p));
  return { findings, policyFiles: [...new Set(policyFiles)].sort(), runnerInputs };
}

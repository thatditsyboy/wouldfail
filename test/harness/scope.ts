/** Runs the pipeline front half against a fixture repo, the way `wf` would, and returns the
 * fields that become `run.range`, `files[]` and `skipped[]` in the report. */
import type { ConfigLayer } from "../../src/config/validate.ts";
import { nodeFs } from "../../src/core/fs-port.ts";
import { createLogger, type LogFormat, type Verbosity } from "../../src/core/log.ts";
import { analyzeScope, type ScopeAnalysis } from "../../src/core/pipeline.ts";
import type { Context } from "../../src/core/types.ts";
import type { FixtureRepo } from "./fixture-repo.ts";

export interface ScopeOptions {
  readonly range?: string | null;
  readonly context?: Context;
  readonly flags?: ConfigLayer;
  readonly configPath?: string | null;
  readonly policyFrom?: string | null;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pr?: { readonly baseSha: string; readonly headSha: string };
  readonly verbosity?: Verbosity;
  readonly logFormat?: LogFormat;
}

export interface ScopeRun extends ScopeAnalysis {
  readonly log: string;
}

export function repoEnv(repo: FixtureRepo): Record<string, string | undefined> {
  return { PATH: process.env["PATH"], HOME: repo.home };
}

export function scopeOf(repo: FixtureRepo, options: ScopeOptions = {}): ScopeRun {
  let log = "";
  const logger = createLogger({
    verbosity: options.verbosity ?? "quiet",
    format: options.logFormat ?? "text",
    write: (text) => {
      log += text;
    },
    clock: { now: () => 0, monotonic: () => 0 },
  });
  const analysis = analyzeScope(
    {
      cwd: options.cwd ?? repo.dir,
      range: options.range ?? null,
      context: options.context ?? "cli",
      flags: options.flags ?? new Map(),
      configPath: options.configPath ?? null,
      policyFrom: options.policyFrom ?? null,
      noStrictBaseline: false,
      ...(options.pr === undefined ? {} : { pr: options.pr }),
    },
    { fs: nodeFs, logger, env: options.env ?? repoEnv(repo) },
  );
  return { ...analysis, log };
}

/** `files[].path` and `skipped[]` as plain data, for compact assertions. */
export function paths(run: ScopeAnalysis): string[] {
  return run.scope.files.map((f) => f.path);
}

export function skippedMap(run: ScopeAnalysis): Record<string, string> {
  return Object.fromEntries(run.scope.skipped.map((s) => [s.path, s.reason]));
}

export function linesOf(run: ScopeAnalysis, path: string): readonly number[] | undefined {
  return run.scope.files.find((f) => f.path === path)?.lines;
}

/**
 * Hardened git invocation (02 §2.2.1, SEC-23, TC-RNG-027). The only place in git/ that starts
 * a process.
 *
 * - argv arrays, never a shell
 * - `-c` overrides that neutralise hooks, fsmonitor, pagers, external diff drivers, protocols and
 *   output-shaping user config (`diff.noprefix`, `color.ui`, `core.quotePath`, ...)
 * - a minimal env built from an allowlist: no inherited `GIT_*` variable can redirect the repo,
 *   the index, the config or the diff program; `GIT_TERMINAL_PROMPT=0`; `GIT_OPTIONAL_LOCKS=0`
 *   so read-only commands never take the index lock or rewrite it
 * - user revisions are validated and passed after `--end-of-options` (range.ts)
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { envNames } from "../core/env-names.ts";
import { WouldfailError } from "../core/errors.ts";
import type { Logger } from "../core/log.ts";
import type { ProcOptions, ProcPort, ProcResult } from "../core/ports.ts";
import { type BinaryProbe, resolveTrustedBinary, trustedPath } from "../core/trusted-bin.ts";
import type { Context } from "../core/types.ts";
import { objectFailure } from "./objects.ts";

export const HARDENED_CONFIG: readonly string[] = Object.freeze([
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
  "-c",
  "protocol.allow=never",
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "-c",
  "color.ui=never",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "log.showSignature=false",
  // Review M2: settings that change how hunks are printed, and so which line numbers we read.
  "-c",
  "diff.interHunkContext=0",
  "-c",
  "diff.suppressBlankEmpty=false",
  "-c",
  "diff.context=3",
  "-c",
  "core.attributesFile=/dev/null",
]);

/** Flags every diff-producing call must carry (SEC-23). */
export const DIFF_SAFETY: readonly string[] = Object.freeze([
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
]);

const PASSED_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SYSTEMROOT", "TMPDIR"];

/** The complete env for a git child. Values come from the parent only for allowlisted names. */
export function gitEnv(
  parent: Readonly<Record<string, string | undefined>>,
  context: Context,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSED_ENV) {
    const value = parent[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  env["LANG"] = "C";
  env["LC_ALL"] = "C";
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GIT_OPTIONAL_LOCKS"] = "0";
  env["GIT_ATTR_NOSYSTEM"] = "1";
  env["GIT_ADVICE"] = "0";
  // WF-E329: a partial clone never fetches a missing object behind the user's back.
  env["GIT_NO_LAZY_FETCH"] = "1";
  if (context === "action") {
    env["GIT_CONFIG_NOSYSTEM"] = "1";
    // R-PM3: no PATH entry the PR could have added (`$GITHUB_PATH`) reaches git's own helpers.
    env["PATH"] = trustedPath();
  }
  return env;
}

/** Real filesystem probe for resolveTrustedBinary. */
export const nodeBinaryProbe: BinaryProbe = {
  realDir(path) {
    try {
      return realpathSync.native(path);
    } catch {
      return null;
    }
  },
  realExecutable(path) {
    try {
      const real = realpathSync.native(path);
      if (!statSync(real).isFile()) {
        return null;
      }
      accessSync(real, constants.X_OK);
      return real;
    } catch {
      return null;
    }
  },
};

/**
 * The git binary to run. CLI and hook: `git` from PATH. Action (R-PM3): an absolute path from
 * the fixed system list, never a PATH entry under the workspace, the runner temp dir or HOME.
 */
export function gitBinary(
  context: Context,
  parentEnv: Readonly<Record<string, string | undefined>>,
  probe: BinaryProbe = nodeBinaryProbe,
): string {
  if (context !== "action") {
    return "git";
  }
  const path = resolveTrustedBinary("git", parentEnv, probe);
  if (path === null) {
    throw new WouldfailError(
      "WF-E310",
      "no trusted git binary found: in Action mode git must be installed in /usr/bin, /bin, /usr/local/bin or /opt/homebrew/bin",
      "use a GitHub-hosted runner image, or install git system-wide on the runner",
    );
  }
  return path;
}

export interface GitResult {
  readonly status: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export interface Git {
  /** Repository working directory every call runs in. */
  readonly cwd: string;
  /** Runs `git <hardened -c ...> <args>`. Throws WF-E401 when git cannot start or is killed. */
  run(args: readonly string[], options?: { readonly input?: Buffer | string }): GitResult;
  /** Like run, but a non-zero exit throws `onError(stderr)`. Returns stdout. */
  ok(args: readonly string[], onError: (stderr: string) => WouldfailError): Buffer;
}

export interface GitOptions {
  readonly cwd: string;
  readonly context: Context;
  readonly logger: Logger;
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly proc?: ProcPort;
  /** More `-c` pairs placed after HARDENED_CONFIG (the filter-driver overrides). */
  readonly extraConfig?: readonly string[];
  /** Probe for the Action's trusted-binary lookup (tests); defaults to the real filesystem. */
  readonly binaryProbe?: BinaryProbe;
}

/** ProcPort backed by `child_process.spawnSync` (no shell). */
export const spawnSyncPort: ProcPort = {
  run(file: string, args: readonly string[], options: ProcOptions): ProcResult {
    const started = performance.now();
    const result = spawnSync(file, [...args], {
      cwd: options.cwd,
      env: { ...options.env },
      input: options.input,
      maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
      timeout: options.timeoutMs,
      shell: false,
      windowsHide: true,
    });
    return {
      status: result.status,
      signal: result.signal,
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
      stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0),
      spawnError: result.error === undefined ? null : result.error.message,
      durationMs: Math.round(performance.now() - started),
    };
  },
};

/**
 * Premortem M18, N-PM-33: in hook mode untracked files are listed with the per-directory
 * `.gitignore` files only. `.git/info/exclude` and `core.excludesFile` live outside the tree, so
 * an agent could hide a new source file there and no diff would show it.
 */
export const HOOK_EXCLUDES: readonly string[] = Object.freeze([
  "-c",
  "core.excludesFile=/dev/null",
]);

/** `--exclude-standard` becomes `--exclude-per-directory=.gitignore` in hook mode (M18). */
export function hookArgs(context: Context, args: readonly string[]): readonly string[] {
  if (context !== "hook") {
    return args;
  }
  return args.map((arg) =>
    arg === "--exclude-standard" ? "--exclude-per-directory=.gitignore" : arg,
  );
}

export function createGit(options: GitOptions): Git {
  const proc = options.proc ?? spawnSyncPort;
  const env = gitEnv(options.parentEnv, options.context);
  const contextConfig = options.context === "hook" ? HOOK_EXCLUDES : [];
  const binary = gitBinary(options.context, options.parentEnv, options.binaryProbe);
  // Values wouldfail itself sets are constants, not user data, so they may be logged (SEC-45
  // forbids logging inherited values only).
  const fixedEnv = Object.entries(env)
    .filter(([name]) => !PASSED_ENV.includes(name))
    .map(([name, value]) => `${name}=${value}`)
    .sort();
  const run = (
    args: readonly string[],
    runOptions: { readonly input?: Buffer | string } = {},
  ): GitResult => {
    const argv = [
      ...HARDENED_CONFIG,
      ...contextConfig,
      ...(options.extraConfig ?? []),
      ...hookArgs(options.context, args),
    ];
    const result = proc.run(binary, argv, {
      cwd: options.cwd,
      env,
      ...(runOptions.input === undefined ? {} : { input: runOptions.input }),
      timeoutMs: 120_000,
    });
    options.logger.event("git.spawn", {
      argv: [binary, ...argv],
      env: envNames(env),
      fixedEnv,
      status: result.status,
      ms: result.durationMs,
    });
    if (result.spawnError !== null || result.status === null) {
      throw new WouldfailError(
        "WF-E401",
        `internal error: git could not run (${result.spawnError ?? `killed by ${result.signal ?? "a signal"}`})`,
        "install git 2.30 or newer and make sure it is on PATH (`git --version`)",
      );
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr.toString("utf8") };
  };
  const git: Git = {
    cwd: options.cwd,
    run,
    ok(args, onError) {
      const result = run(args);
      if (result.status !== 0) {
        throw objectFailure(git, args, onError(result.stderr));
      }
      return result.stdout;
    },
  };
  return git;
}

const MIN_GIT: readonly [number, number] = [2, 30];

/** Parses `git version 2.54.0 (Apple Git-157)`. */
export function parseGitVersion(text: string): [number, number, number] | null {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/** WF-E310 below git 2.30 (checked once per run). */
export function checkGitVersion(git: Git, logger: Logger): string {
  const result = git.run(["--version"]);
  const text = result.stdout.toString("utf8").trim();
  const version = parseGitVersion(text);
  logger.event("git.version", { version: text });
  if (
    version === null ||
    version[0] < MIN_GIT[0] ||
    (version[0] === MIN_GIT[0] && version[1] < MIN_GIT[1])
  ) {
    throw new WouldfailError(
      "WF-E310",
      `git 2.30 or newer is required, found ${JSON.stringify(text)}`,
    );
  }
  return version.join(".");
}

/**
 * Overrides that disable every filter driver configured for this repository (review M1). A
 * `.gitattributes` line such as `*.ts filter=evil` makes `git diff` against the working tree run
 * `filter.evil.clean`/`.process`; these `-c` pairs empty those commands and mark the driver as
 * not required, so nothing runs and a missing tool (git-lfs) cannot fail the diff. LFS files
 * are then compared as their working-tree bytes against the committed pointer.
 */
export function filterOverrides(git: Git): string[] {
  const result = git.run(["config", "-z", "--get-regexp", "^filter\\."]);
  const names = new Set<string>();
  for (const record of result.stdout.toString("utf8").split("\0")) {
    const key = record.split("\n")[0] ?? "";
    const match = /^filter\.(.+)\.[^.]+$/s.exec(key);
    if (match?.[1] !== undefined) {
      names.add(match[1]);
    }
  }
  const out: string[] = [];
  for (const name of [...names].sort()) {
    if (/[=\n\0]/.test(name)) {
      throw new WouldfailError(
        "WF-E309",
        `the git filter driver ${JSON.stringify(name)} (config keys ${JSON.stringify(`filter.${name}.*`)}) cannot be disabled safely`,
        `remove or rename the ${JSON.stringify(`filter.${name}`)} entries in the repository's git config (\`git config --remove-section\`)`,
      );
    }
    for (const field of ["clean", "smudge", "process"]) {
      out.push("-c", `filter.${name}.${field}=`);
    }
    out.push("-c", `filter.${name}.required=false`);
  }
  return out;
}

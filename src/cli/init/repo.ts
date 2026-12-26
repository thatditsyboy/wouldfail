/**
 * Read-only repository facts for `init` (M-20, R-PM3, TC-INI-005): the top-level directory, the
 * GitHub `owner/repo` of `origin`, and the default branch. git runs through the ProcPort with argv
 * arrays and a minimal env (never a shell, no inherited `GIT_*`), hooks and fsmonitor off. The
 * remote URL itself is never printed (it may carry credentials); only the parsed slug is.
 */
import type { ProcPort } from "../../core/ports.ts";

export interface GithubSlug {
  readonly owner: string;
  readonly repo: string;
}

export interface RepoFacts {
  /** Absolute top-level directory, or the cwd outside a git repository. */
  readonly root: string;
  readonly inGit: boolean;
  /** `none`: no `origin`; `other`: `origin` is not a github.com URL. */
  readonly remote: "github" | "other" | "none";
  readonly slug: GithubSlug | null;
  readonly defaultBranch: string | null;
  /**
   * The default branch as the hook resolves it (origin/HEAD, origin/main, origin/master, main,
   * master), with no fallback to the current branch; null when none resolves (OQ-16).
   */
  readonly hookDefaultBranch: string | null;
}

const GIT_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.allow=never",
];

function gitEnv(parent: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "SYSTEMROOT"]) {
    const value = parent[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return {
    ...env,
    LANG: "C",
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

type GitRead = (args: readonly string[]) => string | null;

function gitReader(proc: ProcPort, cwd: string, env: Record<string, string>): GitRead {
  return (args) => {
    const result = proc.run("git", [...GIT_CONFIG, ...args], { cwd, env, timeoutMs: 30_000 });
    if (result.status !== 0 || result.spawnError !== null) {
      return null;
    }
    const text = result.stdout.toString("utf8").trim();
    return text.length > 0 ? text : null;
  };
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const URL_FORMS = [
  /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  /^(?:[^@/:]+@)?github\.com:\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
];

/** `owner/repo` from a github.com remote URL (ssh, scp-like or https form), else null. */
export function parseGithubRemote(url: string): GithubSlug | null {
  for (const form of URL_FORMS) {
    const match = form.exec(url.trim());
    const owner = match?.[1];
    const repo = match?.[2];
    if (owner !== undefined && repo !== undefined) {
      const ok = OWNER.test(owner) && REPO.test(repo) && repo !== "." && repo !== "..";
      return ok ? { owner, repo } : null;
    }
  }
  return null;
}

/** A branch name safe to place in YAML unquoted, else null. */
export function safeBranch(name: string | null): string | null {
  return name !== null && /^[A-Za-z0-9._/-]+$/.test(name) && !name.startsWith("-") ? name : null;
}

/** origin/HEAD, then origin/main, origin/master, then local main, master (the hook's order). */
function namedDefaultBranch(git: GitRead): string | null {
  const symbolic = git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (symbolic?.startsWith("refs/remotes/origin/") === true) {
    return safeBranch(symbolic.slice("refs/remotes/origin/".length));
  }
  const candidates: ReadonlyArray<readonly [string, string]> = [
    ["refs/remotes/origin/main", "main"],
    ["refs/remotes/origin/master", "master"],
    ["refs/heads/main", "main"],
    ["refs/heads/master", "master"],
  ];
  for (const [ref, name] of candidates) {
    if (git(["rev-parse", "--verify", "--quiet", "--end-of-options", ref]) !== null) {
      return name;
    }
  }
  return null;
}

export function readRepoFacts(
  proc: ProcPort,
  cwd: string,
  parentEnv: Readonly<Record<string, string | undefined>>,
): RepoFacts {
  const env = gitEnv(parentEnv);
  const top = gitReader(proc, cwd, env)(["rev-parse", "--show-toplevel"]);
  if (top === null) {
    return {
      root: cwd,
      inGit: false,
      remote: "none",
      slug: null,
      defaultBranch: null,
      hookDefaultBranch: null,
    };
  }
  const git = gitReader(proc, top, env);
  const url = git(["remote", "get-url", "origin"]);
  const slug = url === null ? null : parseGithubRemote(url);
  const named = namedDefaultBranch(git);
  return {
    root: top,
    inGit: true,
    remote: url === null ? "none" : slug === null ? "other" : "github",
    slug,
    defaultBranch: named ?? safeBranch(git(["symbolic-ref", "--quiet", "--short", "HEAD"])),
    hookDefaultBranch: named,
  };
}

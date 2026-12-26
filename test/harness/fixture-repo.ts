/**
 * Fixture-repo harness (02 §7.1, 06 §3.1). Materialises a declarative spec into a fresh temporary
 * git repository:
 *
 *   1. `git init` on `main`, apply `gitconfig`, write `base` (+ `.gitattributes`) and base
 *      gitlinks, commit "base"
 *   2. branch `feature`, overlay `head`, apply `headRenames` (`git mv`), delete `headDeletes`,
 *      set head gitlinks, commit "head"
 *   3. run `setup` (setup.sh) for shapes trees can't express: extra commits, remotes, shallow
 *      clones, merges, detached HEAD (cwd = repo, same isolated env)
 *   4. overlay `worktree` (uncommitted edits) and `untracked` (new files, never added)
 *
 * A tree entry is bytes (string = UTF-8, Buffer = exact), `{ symlink: target }`, or
 * `{ content, mode }` for an executable bit. Git runs with an isolated config (no system or
 * global config, fixed identity and dates), so SHAs are identical on every machine and run.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type FileEntry =
  | string
  | Buffer
  | { readonly symlink: string }
  | { readonly content: string | Buffer; readonly mode: number };

/** Repo-relative path → entry. */
export type FileTree = Readonly<Record<string, FileEntry>>;

/**
 * A wide `minTimeout` for fixtures whose tests pin run outcomes through real runner processes,
 * not timing. Under DX-1 the default T can be 2 s, and on a loaded CI a first run (or a canary)
 * that overruns it is re-run serially at 2T (P4-D7, P4-D8); a run that overruns 2T as well cannot
 * be measured. Timing-specific tests keep their own small T.
 */
export const CALM = { minTimeout: 30 } as const;
export const CALM_CONFIG: Readonly<Record<string, string>> = {
  "wouldfail.config.json": JSON.stringify(CALM),
};

export interface FixtureSpec {
  readonly base: FileTree;
  readonly head?: FileTree;
  /** `git mv` in the head commit, applied after `head` is overlaid: from → to. */
  readonly headRenames?: Readonly<Record<string, string>>;
  readonly headDeletes?: readonly string[];
  readonly worktree?: FileTree;
  readonly untracked?: FileTree;
  /** Written as `.gitattributes` in the base commit. */
  readonly gitattributes?: string;
  /** Repo-local git config file text (06 §3.1 `gitconfig`), applied right after init. */
  readonly gitconfig?: string;
  /** `git config` key/values set after init (kept for one-off tests). */
  readonly gitConfig?: Readonly<Record<string, string>>;
  /** Submodule pointers (mode 160000) by path → commit SHA, in base and head. */
  readonly gitlinks?: {
    readonly base?: Readonly<Record<string, string>>;
    readonly head?: Readonly<Record<string, string>>;
  };
  /** Shell script (06 §3.1 `setup.sh`), run with `sh` after the head commit. */
  readonly setup?: string;
}

export interface FixtureRepo {
  readonly dir: string;
  /** A private HOME for the fixture (its `.gitconfig` is what product code sees as the user's). */
  readonly home: string;
  readonly baseSha: string;
  readonly headSha: string;
  /** Runs git in the fixture with the same isolated environment. */
  git(args: readonly string[], input?: string): string;
  /** The isolated env, for spawning other processes against the fixture. */
  readonly env: Readonly<Record<string, string>>;
  cleanup(): void;
}

const FIXED_DATE = "2026-01-01T00:00:00Z";

export function fixtureGitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig-harness"),
    GIT_AUTHOR_NAME: "Fixture Author",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture Author",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
  };
}

function assertInside(path: string): void {
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error(`fixture path escapes the repo: ${path}`);
  }
}

function writeEntry(target: string, entry: FileEntry): void {
  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(target) || isLink(target)) {
    rmSync(target, { force: true });
  }
  if (typeof entry === "string" || Buffer.isBuffer(entry)) {
    writeFileSync(target, entry);
  } else if ("symlink" in entry) {
    symlinkSync(entry.symlink, target);
  } else {
    writeFileSync(target, entry.content);
    chmodSync(target, entry.mode);
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function writeTree(root: string, tree: FileTree): void {
  for (const [path, entry] of Object.entries(tree)) {
    assertInside(path);
    writeEntry(join(root, path), entry);
  }
}

function setGitlinks(
  git: FixtureRepo["git"],
  links: Readonly<Record<string, string>> | undefined,
): void {
  for (const [path, sha] of Object.entries(links ?? {})) {
    assertInside(path);
    git(["update-index", "--add", "--cacheinfo", `160000,${sha},${path}`]);
  }
}

/** Commits the index as staged (gitlinks have no worktree dir, so no `add --all` here). */
function commitAll(git: FixtureRepo["git"], message: string): string {
  git(["commit", "--quiet", "--allow-empty", "-m", message]);
  return git(["rev-parse", "HEAD"]).trim();
}

export function createFixtureRepo(spec: FixtureSpec): FixtureRepo {
  const root = mkdtempSync(join(tmpdir(), "wf-fixture-"));
  const home = join(root, "home");
  const dir = join(root, "repo");
  mkdirSync(home);
  mkdirSync(dir);
  writeFileSync(join(home, ".gitconfig-harness"), "");
  const env = fixtureGitEnv(home);
  const git = (args: readonly string[], input?: string): string =>
    execFileSync("git", [...args], {
      cwd: dir,
      env,
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
      stdio: ["pipe", "pipe", "pipe"],
    });
  try {
    git(["init", "--quiet", "--initial-branch=main"]);
    if (spec.gitconfig !== undefined) {
      writeFileSync(
        join(dir, ".git", "config"),
        `${readFileSync(join(dir, ".git", "config"), "utf8")}\n${spec.gitconfig}\n`,
      );
    }
    for (const [key, value] of Object.entries(spec.gitConfig ?? {})) {
      git(["config", key, value]);
    }
    writeTree(dir, spec.base);
    if (spec.gitattributes !== undefined) {
      writeFileSync(join(dir, ".gitattributes"), spec.gitattributes);
    }
    git(["add", "--all"]);
    setGitlinks(git, spec.gitlinks?.base);
    const baseSha = commitAll(git, "base");

    git(["switch", "--quiet", "-c", "feature"]);
    writeTree(dir, spec.head ?? {});
    for (const [from, to] of Object.entries(spec.headRenames ?? {})) {
      assertInside(from);
      assertInside(to);
      mkdirSync(dirname(join(dir, to)), { recursive: true });
      git(["mv", "--", from, to]);
    }
    for (const path of spec.headDeletes ?? []) {
      git(["rm", "--quiet", "--", path]);
    }
    git(["add", "--all"]);
    setGitlinks(git, spec.gitlinks?.head);
    const headSha = commitAll(git, "head");

    if (spec.setup !== undefined) {
      execFileSync("sh", ["-eu", "-c", spec.setup], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    writeTree(dir, spec.worktree ?? {});
    writeTree(dir, spec.untracked ?? {});
    return {
      dir,
      home,
      baseSha,
      headSha,
      git,
      env,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error: unknown) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function readTree(dir: string): Record<string, FileEntry> {
  const out: Record<string, FileEntry> = {};
  const visit = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const rel = relative(dir, full).split(sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        out[rel] = { symlink: readlinkSync(full) };
      } else if (stat.isDirectory()) {
        visit(full);
      } else if ((stat.mode & 0o111) !== 0) {
        out[rel] = { content: readFileSync(full), mode: 0o755 };
      } else {
        out[rel] = readFileSync(full);
      }
    }
  };
  visit(dir);
  return out;
}

function optionalTree(dir: string): Record<string, FileEntry> | undefined {
  try {
    return lstatSync(dir).isDirectory() ? readTree(dir) : undefined;
  } catch {
    return undefined;
  }
}

function optionalText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Scenario metadata from `scenario.json` (06 §3.1). Only `git` is read by the harness itself. */
export interface Scenario {
  readonly runner?: string;
  readonly args?: readonly string[];
  readonly context?: "cli" | "hook" | "action";
  readonly config?: unknown;
  readonly git?: {
    readonly headDeletes?: readonly string[];
    readonly headRenames?: Readonly<Record<string, string>>;
    readonly gitlinks?: FixtureSpec["gitlinks"];
  };
  readonly expect?: Readonly<Record<string, unknown>>;
}

/**
 * Loads `test/fixtures/<name>/` (scenario.json + base/ head/ worktree/ untracked/ + optional
 * `gitattributes`, `gitconfig` and `setup.sh`) into a spec. Bytes, symlinks and executable bits
 * are read exactly; nothing is normalised.
 */
export function loadFixtureSpec(fixtureDir: string): { scenario: Scenario; spec: FixtureSpec } {
  const scenario = JSON.parse(readFileSync(join(fixtureDir, "scenario.json"), "utf8")) as Scenario;
  const base = optionalTree(join(fixtureDir, "base"));
  if (base === undefined) {
    throw new Error(`${fixtureDir} has no base/ directory`);
  }
  const optional = {
    head: optionalTree(join(fixtureDir, "head")),
    worktree: optionalTree(join(fixtureDir, "worktree")),
    untracked: optionalTree(join(fixtureDir, "untracked")),
    gitattributes: optionalText(join(fixtureDir, "gitattributes")),
    gitconfig: optionalText(join(fixtureDir, "gitconfig")),
    setup: optionalText(join(fixtureDir, "setup.sh")),
    headDeletes: scenario.git?.headDeletes,
    headRenames: scenario.git?.headRenames,
    gitlinks: scenario.git?.gitlinks,
  };
  const spec = {
    base,
    ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
  } as FixtureSpec;
  return { scenario, spec };
}

/**
 * Links `<repo>/node_modules` (or `<repo>/<subdir>/node_modules`) to the shared install in
 * `test/.deps/<runner>@<version>/node_modules` (02 §7.1). Returns false when that install is absent.
 */
export function linkDeps(repo: FixtureRepo, runnerAtVersion: string, subdir = ""): boolean {
  const deps = join(
    dirname(dirname(fileURLToPath(import.meta.url))),
    ".deps",
    runnerAtVersion,
    "node_modules",
  );
  if (!existsSync(deps)) {
    return false;
  }
  const target = join(repo.dir, subdir, "node_modules");
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(deps, target, "dir");
  return true;
}

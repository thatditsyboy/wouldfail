/**
 * The demo's throwaway repository (FR-90, R26): `base/` is committed on `main`, then `change/` is
 * laid over it as uncommitted work, which is what a run with no range checks. Git runs hardened,
 * with a fixed identity, and never in the user's directory.
 */
import { WouldfailError } from "../core/errors.ts";
import type { Logger } from "../core/log.ts";
import { createGit } from "./exec.ts";

const IDENTITY = [
  "-c",
  "user.name=wouldfail demo",
  "-c",
  "user.email=demo@wouldfail.invalid",
  "-c",
  "commit.gpgsign=false",
];

export interface DemoRepoDeps {
  /** Copies the directory `from` into `to` (created if missing), without following symlinks. */
  readonly copyTree: (from: string, to: string) => void;
  readonly logger: Logger;
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
}

/**
 * `dir` holds `base/` and `change/` (a copy of `examples/retry`). Makes `dir/repo` a git repo on
 * `main` with the change uncommitted, and returns its path.
 */
export function prepareDemoRepo(dir: string, deps: DemoRepoDeps): string {
  const repo = `${dir}/repo`;
  deps.copyTree(`${dir}/base`, repo);
  const git = createGit({
    cwd: repo,
    context: "cli",
    logger: deps.logger,
    parentEnv: deps.parentEnv,
  });
  const fail = (stderr: string) =>
    new WouldfailError(
      "WF-E401",
      `internal error: the demo repository could not be prepared (${stderr.trim().split("\n")[0] ?? ""})`,
    );
  git.ok(["init", "-q", "-b", "main"], fail);
  git.ok(["add", "-A"], fail);
  git.ok([...IDENTITY, "commit", "-q", "--no-verify", "-m", "before the change"], fail);
  deps.copyTree(`${dir}/change`, repo);
  return repo;
}

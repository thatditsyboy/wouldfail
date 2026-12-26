// M-20 / TC-INI-005 against real git (offline): `init --badge` reads the default branch from
// origin/HEAD and the slug from `origin`, and writes at the top level from a subdirectory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../../src/cli/io.ts";
import { runCli } from "../../../src/cli/run-cli.ts";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import { spawnSyncPort } from "../../../src/git/exec.ts";
import { fixtureGitEnv } from "../../harness/fixture-repo.ts";

let root: string;
let env: Record<string, string>;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "wf-init-git-")));
  const home = join(root, ".home");
  mkdirSync(home);
  env = fixtureGitEnv(home);
  root = join(root, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  git("init", "--quiet", "-b", "trunk");
  writeFileSync(join(root, "README.md"), "# api\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "init");
});
afterEach(() => rmSync(join(root, ".."), { recursive: true, force: true }));

function run(argv: string[], cwd = root) {
  const out = { stdout: "", stderr: "" };
  const io: CliIo = {
    stdout: (text) => {
      out.stdout += text;
    },
    stderr: (text) => {
      out.stderr += text;
    },
    cwd,
    env,
    fs: nodeTreeFs,
    proc: spawnSyncPort,
  };
  const code = runCli(argv, io);
  return { code, ...out };
}

describe("init --badge with real git (M-20)", () => {
  it("TC-INI-005 uses origin/HEAD (trunk) and the scp-style origin slug", () => {
    git("remote", "add", "origin", "git@github.com:acme/api.git");
    git("update-ref", "refs/remotes/origin/trunk", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git("checkout", "--quiet", "-b", "feature");
    const result = run(["init", "--badge"], join(root, "src"));
    expect(result.code).toBe(0);
    const text = readFileSync(join(root, ".github/workflows/wouldfail-badge.yml"), "utf8");
    expect(text).toContain("    branches: [trunk]\n");
    expect(result.stdout).toContain("acme/api/wouldfail-data/badge.json");
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe("# api\n");
    expect(`${result.stdout}${result.stderr}`).not.toContain(root);
  });

  it("TC-INI-005 https remote without origin/HEAD falls back to the local default", () => {
    git("remote", "add", "origin", "https://github.com/acme/api");
    const result = run(["init", "--badge"]);
    expect(result.code).toBe(0);
    // No origin/main, origin/master, main or master: the current branch.
    expect(readFileSync(join(root, ".github/workflows/wouldfail-badge.yml"), "utf8")).toContain(
      "branches: [trunk]",
    );
    expect(result.stdout).toContain("acme/api/wouldfail-data/badge.json");
  });
});

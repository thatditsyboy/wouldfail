import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeFs } from "../../src/core/fs-port.ts";
import { silentLogger } from "../../src/core/log.ts";
import { createGit } from "../../src/git/exec.ts";
import { materializeHead } from "../../src/git/materialize.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { gitHeadMaterialize, gitRangeBasic, numbered } from "../harness/git-fixtures.ts";
import { paths, repoEnv, scopeOf } from "../harness/scope.ts";

const repos: FixtureRepo[] = [];
function repo(spec: FixtureSpec): FixtureRepo {
  const r = createFixtureRepo(spec);
  repos.push(r);
  return r;
}
afterAll(() => {
  for (const r of repos) {
    r.cleanup();
  }
});

const sha = (r: FixtureRepo, ref: string) => r.git(["rev-parse", ref]).trim();

describe("committed heads", () => {
  it("TC-RNG-021 / TC-RNG-022 a copy of the working tree is rewritten to B's content", () => {
    const r = repo(gitHeadMaterialize);
    const copy = mkdtempSync(join(tmpdir(), "wf-sbx-"));
    try {
      cpSync(r.dir, copy, {
        recursive: true,
        filter: (src) => !src.includes(`${join(r.dir, ".git")}`),
      });
      const before = readFileSync(join(r.dir, "src/a.ts"));
      const git = createGit({
        cwd: r.dir,
        context: "cli",
        logger: silentLogger(),
        parentEnv: repoEnv(r),
      });
      const result = materializeHead(git, r.headSha, copy, nodeFs);
      expect(readFileSync(join(copy, "src/a.ts"), "utf8")).toBe(
        r.git(["show", `${r.headSha}:src/a.ts`]),
      );
      expect(readFileSync(join(copy, "package.json"), "utf8")).toBe('{"name":"y"}\n');
      expect(existsSync(join(copy, "src/gone.ts"))).toBe(false);
      expect(existsSync(join(copy, "src/scratch.ts"))).toBe(true);
      expect(result.deleted).toEqual(["src/gone.ts"]);
      expect(readFileSync(join(r.dir, "src/a.ts")).equals(before)).toBe(true);
      expect(readFileSync(join(r.dir, "src/a.ts"), "utf8")).toBe(
        numbered(4, (i) => (i === 3 ? "export const v3 = 999;" : undefined)),
      );
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("review M3: materialization never writes or deletes through a symlinked directory", () => {
    const r = repo({
      base: { "src/a.ts": numbered(2), "lib/old.txt": "old\n" },
      head: { "lib/owned.txt": "owned\n", "src/a.ts": numbered(2, () => "export const x = 0;") },
      headDeletes: ["lib/old.txt"],
      setup: "git switch -q main",
    });
    const work = mkdtempSync(join(tmpdir(), "wf-m3-"));
    try {
      const copy = join(work, "sandbox");
      const outside = join(work, "outside");
      mkdirSync(join(copy, "src"), { recursive: true });
      mkdirSync(outside);
      writeFileSync(join(outside, "old.txt"), "victim\n");
      writeFileSync(join(copy, "src", "a.ts"), numbered(2));
      symlinkSync("../outside", join(copy, "lib"));
      const git = createGit({
        cwd: r.dir,
        context: "cli",
        logger: silentLogger(),
        parentEnv: repoEnv(r),
      });
      const result = materializeHead(git, r.headSha, copy, nodeFs);
      expect(existsSync(join(outside, "owned.txt"))).toBe(false);
      expect(readFileSync(join(outside, "old.txt"), "utf8")).toBe("victim\n");
      expect(result.skipped).toEqual(expect.arrayContaining(["lib/owned.txt"]));
      expect(readFileSync(join(copy, "src", "a.ts"), "utf8")).toBe(
        numbered(2, () => "export const x = 0;"),
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("TC-RNG-024 a PR merge-commit checkout uses base..HEAD (two-dot)", () => {
    const r = repo({
      ...gitRangeBasic,
      setup: `${gitRangeBasic.setup}\ngit switch -q --detach main\ngit merge -q --no-ff --no-edit feature`,
    });
    const base = sha(r, "main");
    const run = scopeOf(r, { context: "action", pr: { baseSha: base, headSha: r.headSha } });
    expect(run.range).toMatchObject({ kind: "two-dot", base, head: sha(r, "HEAD") });
    expect(paths(run)).toEqual(["src/a.ts"]);
  });

  it("TC-RNG-025 a head-SHA checkout uses base...head (merge base)", () => {
    const r = repo(gitRangeBasic);
    const run = scopeOf(r, {
      context: "action",
      pr: { baseSha: sha(r, "main"), headSha: r.headSha },
    });
    expect(run.range).toMatchObject({ kind: "merge-base", base: r.baseSha, head: r.headSha });
    expect(paths(run)).toEqual(["src/a.ts"]);
  });
});

// RNG: range resolution (06a), plus TC-SEC-036 and TC-RNG-027 (SEC-23).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { WouldfailError } from "../../src/core/errors.ts";
import { silentLogger } from "../../src/core/log.ts";
import { createGit } from "../../src/git/exec.ts";
import { resolvePrRange } from "../../src/git/range.ts";
import { errorBlocks, FR103 } from "../harness/diagnostics.ts";
import { expectNoRunner } from "../harness/doctor.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import {
  gitLocalBranches,
  gitNoDefaultBranch,
  gitOriginHead,
  gitOriginOnly,
  gitRangeBasic,
  gitWorktreeDirty,
} from "../harness/git-fixtures.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { linesOf, paths, repoEnv, scopeOf } from "../harness/scope.ts";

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

function cliError(r: FixtureRepo, argv: string[], cwd = r.dir) {
  const result = runInProcess(argv, cwd, repoEnv(r));
  return { ...result, blocks: errorBlocks(result.stderr) };
}

describe("range resolution", () => {
  const basic = repo(gitRangeBasic);

  it("TC-RNG-001 three-dot range = merge-base(A,B)..B", () => {
    const run = scopeOf(basic, { range: "main...feature" });
    expect(paths(run)).toEqual(["src/a.ts"]);
    expect(linesOf(run, "src/a.ts")).toEqual([10, 11, 12]);
    expect(run.range.kind).toBe("merge-base");
    expect(run.range.base).toBe(basic.baseSha);
    expect(run.range.base).toMatch(/^[0-9a-f]{40}$/);
    expect(run.range.head).toBe(basic.headSha);
    expect(run.range.input).toBe("main...feature");
  });

  it("TC-RNG-002 two-dot range = A..B", () => {
    const run = scopeOf(basic, { range: "main..feature" });
    expect(paths(run)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(run.range.kind).toBe("two-dot");
    expect(run.range.base).toBe(sha(basic, "main"));
  });

  it("TC-RNG-003 unknown left ref: exit 3, WF-E302, one what and one fix line", () => {
    const result = cliError(basic, ["nope...HEAD"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toMatch(FR103);
    expect(result.blocks).toEqual([
      expect.objectContaining({ code: "WF-E302", what: "ref not found: nope" }),
    ]);
  });

  it("TC-RNG-005 default range includes staged, unstaged and untracked files", () => {
    const dirty = repo(gitWorktreeDirty);
    const run = scopeOf(dirty);
    expect(paths(run)).toEqual(
      expect.arrayContaining([
        "src/staged.ts",
        "src/unstaged.ts",
        "src/untracked.ts",
        "src/new/deep.ts",
        "src/both.ts",
      ]),
    );
    expect(run.range.head).toBe("WORKTREE");
    expect(run.range.kind).toBe("worktree");
    expect(run.range.defaultBranch).toBe("main");
    expect(linesOf(run, "src/untracked.ts")).toEqual([1, 2, 3]);
    // TC-DIF-025: staged and unstaged edits of one file merge, without duplicates.
    expect(linesOf(run, "src/both.ts")).toEqual([1, 2]);
  });

  it("TC-RNG-006 a gitignored new file is never in scope", () => {
    const dirty = repo(gitWorktreeDirty);
    const run = scopeOf(dirty);
    expect(paths(run)).not.toContain("src/ignored.ts");
    expect(run.scope.skipped.map((s) => s.path)).not.toContain("src/ignored.ts");
  });

  it("TC-RNG-008 origin/HEAD wins over a local main", () => {
    const r = repo(gitOriginHead);
    const run = scopeOf(r);
    expect(run.range.defaultBranch).toBe("origin/develop");
    expect(run.range.base).toBe(r.git(["merge-base", "origin/develop", "HEAD"]).trim());
    expect(paths(run)).toEqual(["src/a.ts"]);
  });

  it.each([
    ["main", "main"],
    ["master", "master"],
    ["both", "main"],
  ] as const)("TC-RNG-009 local fallback order (%s present) picks %s", (which, expected) => {
    const run = scopeOf(repo(gitLocalBranches(which)));
    expect(run.range.defaultBranch).toBe(expected);
    expect(paths(run)).toEqual(["src/a.ts"]);
  });

  it.each(["main", "master"] as const)(
    "TC-RNG-010 CI clone with only origin/%s resolves",
    (name) => {
      const r = repo(gitOriginOnly(name));
      const run = scopeOf(r);
      expect(run.range.defaultBranch).toBe(`origin/${name}`);
      expect(paths(run)).toEqual(["src/a.ts"]);
    },
  );

  it("TC-RNG-011 no resolvable default branch: exit 2 with the pass-a-range fix", () => {
    const result = cliError(repo(gitNoDefaultBranch), []);
    expect(result.code).toBe(2);
    expect(result.blocks.map((b) => b.code)).toEqual(["WF-E208"]);
    expect(result.stderr).toContain("pass a range, e.g. wouldfail <base>...HEAD");
  });

  it("TC-RNG-013 not a git repository: exit 3, WF-E301", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-norepo-"));
    try {
      const result = runInProcess([], dir, { PATH: process.env["PATH"], HOME: dir });
      expect(result.code).toBe(3);
      expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual(["WF-E301"]);
      expect(result.stderr).toMatch(FR103);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TC-RNG-014 unborn HEAD: exit 3, WF-E301, never exit 4", () => {
    const r = repo({ base: {} });
    r.git(["checkout", "-q", "--orphan", "empty"]);
    r.git(["rm", "-rq", "--cached", "--ignore-unmatch", "."]);
    const result = cliError(r, []);
    expect(result.code).toBe(3);
    expect(result.blocks.map((b) => b.code)).toEqual(["WF-E301"]);
  });

  it("TC-RNG-016 shallow clone: exit 3, WF-E311 with the fetch-depth: 0 fix, no crash", () => {
    const source = repo(gitRangeBasic);
    const clone = mkdtempSync(join(tmpdir(), "wf-shallow-"));
    try {
      execFileSync(
        "git",
        ["clone", "-q", "--depth", "1", `file://${source.dir}`, join(clone, "c")],
        { env: source.env },
      );
      const result = runInProcess([], join(clone, "c"), repoEnv(source));
      expect(result.code).toBe(3);
      expect(errorBlocks(result.stderr)).toEqual([expect.objectContaining({ code: "WF-E311" })]);
      expect(errorBlocks(result.stderr)[0]?.fix).toContain("fetch-depth: 0");
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it("TC-RNG-015 unrelated histories: WF-E311", () => {
    const r = repo({
      base: { "a.ts": "a\n" },
      setup:
        "git switch -q --orphan other && git rm -rqf --ignore-unmatch . && printf 'b\\n' > b.ts && git add b.ts && git commit -q -m other && git switch -q feature",
    });
    const result = cliError(r, ["main...other"]);
    expect(result.code).toBe(3);
    expect(result.blocks.map((b) => b.code)).toEqual(["WF-E311"]);
  });

  it("TC-RNG-017 detached HEAD resolves with and without a range", () => {
    const r = repo({
      ...gitRangeBasic,
      setup: `${gitRangeBasic.setup}\ngit switch -q --detach feature`,
    });
    expect(paths(scopeOf(r))).toEqual(["src/a.ts"]);
    expect(paths(scopeOf(r, { range: "main...HEAD" }))).toEqual(["src/a.ts"]);
  });

  it("TC-RNG-012 single ref = merge-base(A, HEAD) to the working tree", () => {
    const run = scopeOf(basic, { range: "main" });
    expect(run.range).toMatchObject({
      kind: "worktree",
      head: "WORKTREE",
      input: "main",
      base: basic.baseSha,
    });
  });
});

describe("hostile input (SEC-23)", () => {
  const r = repo(gitRangeBasic);

  it.each([
    ["--output=/tmp/x", ["--", "--output=/tmp/wf-rng-020-x"]],
    ["shell metacharacters", ["main;rm -rf ~"]],
    ["a 257-character ref", [`${"a".repeat(257)}...HEAD`]],
    ["a ref with a space", ["main ...HEAD"]],
    ["four dots", ["main....HEAD"]],
    ["dots only", ["..."]],
    ["two two-dot ranges", ["a..b..c"]],
  ])("TC-RNG-020 / TC-RNG-019 %s is rejected with WF-E202 before any git call", (_name, argv) => {
    const result = runInProcess(["--debug", "--log-format", "json", ...argv], r.dir, repoEnv(r));
    expect(result.code).toBe(2);
    const events = result.stderr
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const diagnostic = events.find((e) => e["event"] === "diagnostic");
    expect(diagnostic?.["code"]).toBe("WF-E202");
    for (const event of events.filter((e) => e["event"] === "git.spawn")) {
      const argvLogged = event["argv"] as string[];
      expect(argvLogged[0]).toBe("git");
      expect(argvLogged.join(" ")).not.toContain(argv.at(-1) ?? "");
    }
    expect(existsSync("/tmp/wf-rng-020-x")).toBe(false);
  });

  it("TC-RNG-018 valid revision syntaxes are accepted", () => {
    r.git(["tag", "v1.0", "main"]);
    for (const range of ["main~0...HEAD^", "v1.0^{commit}...HEAD", "HEAD@{0}"]) {
      expect(() => scopeOf(r, { range })).not.toThrow();
    }
  });

  it("TC-SEC-036 Action base input '--output=/tmp/x' is rejected, nothing written", () => {
    const git = createGit({
      cwd: r.dir,
      context: "action",
      logger: silentLogger(),
      parentEnv: repoEnv(r),
    });
    const info = {
      root: r.dir,
      gitDir: join(r.dir, ".git"),
      headSha: r.headSha,
      shallowCommits: new Set<string>(),
    };
    expect(() => resolvePrRange(git, info, "--output=/tmp/wf-sec-036-x", r.headSha)).toThrow(
      WouldfailError,
    );
    expect(existsSync("/tmp/wf-sec-036-x")).toBe(false);
    const cli = runInProcess(["main;rm -rf ~"], r.dir, repoEnv(r));
    expect(cli.code).toBe(2);
  });

  it("TC-RNG-027 every git call is hardened", () => {
    const result = runInProcess(
      ["doctor", "main...feature", "--debug", "--log-format", "json"],
      r.dir,
      repoEnv(r),
    );
    expectNoRunner(result);
    const spawns = result.stderr
      .trim()
      .split("\n")
      // The JSON log lines; the WF-E303 diagnostic (no runner, TC-DOC-002) is plain FR-103 text.
      .filter((l) => l.startsWith("{"))
      .map(
        (l) =>
          JSON.parse(l) as { event: string; argv?: string[]; fixedEnv?: string[]; env?: string[] },
      )
      .filter((e) => e.event === "git.spawn");
    expect(spawns.length).toBeGreaterThan(5);
    for (const spawn of spawns) {
      const argv = spawn.argv?.join(" ") ?? "";
      for (const flag of [
        "-c core.fsmonitor=false",
        "-c core.hooksPath=/dev/null",
        "-c diff.external=",
        "-c core.pager=cat",
        "-c protocol.allow=never",
      ]) {
        expect(argv).toContain(flag);
      }
      if (spawn.argv?.includes("diff")) {
        expect(spawn.argv).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv"]));
      }
      expect(spawn.fixedEnv).toContain("GIT_TERMINAL_PROMPT=0");
      expect(spawn.env).not.toContain("GIT_DIR");
    }
  });

  it("inherited GIT_* variables cannot redirect the repository", () => {
    const other = repo(gitWorktreeDirty);
    const run = scopeOf(r, {
      range: "main...feature",
      env: {
        ...repoEnv(r),
        GIT_DIR: join(other.dir, ".git"),
        GIT_WORK_TREE: other.dir,
        GIT_EXTERNAL_DIFF: "false",
      },
    });
    expect(paths(run)).toEqual(["src/a.ts"]);
  });
});

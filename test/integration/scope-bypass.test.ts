// Phase 1 review B2 / M7 (R-WD1, R-WD2): nothing the change writes can move its own source out of
// scope or move the hook's base or policy. TC-SCP-038..041, TC-RNG-035, TC-SEC-118.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ConfigValue } from "../../src/config/schema.ts";
import type { Context } from "../../src/core/types.ts";
import { errorBlocks } from "../harness/diagnostics.ts";
import { expectNoRunner } from "../harness/doctor.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { numbered } from "../harness/git-fixtures.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { linesOf, paths, repoEnv, scopeOf, skippedMap } from "../harness/scope.ts";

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

const branch = { range: "main...feature" } as const;
const contexts: readonly Context[] = ["cli", "hook", "action"];
const edited = numbered(3, (i) => (i === 2 ? "export const v2 = 0;" : undefined));

/** Bytes with a single NUL at `offset`. */
function nulAt(offset: number): Buffer {
  // Short lines, so the file is never `minified`.
  const bytes = Buffer.from("abcdefghi\n".repeat(Math.ceil((offset + 20) / 10)));
  bytes[offset] = 0;
  return bytes;
}

describe("TC-SCP-038 binary is decided by content, never by attributes", () => {
  it.each(["*.ts binary", "src/*.ts -diff", "*.ts -text"])(
    "a PR adding `%s` keeps src/a.ts in scope",
    (attr) => {
      const r = repo({
        base: {
          "src/a.ts": numbered(3),
          "src/was.ts": nulAt(10),
          "src/late.ts": numbered(2),
          "src/nul.ts": numbered(2),
        },
        head: {
          "src/a.ts": edited,
          ".gitattributes": `${attr}\n`,
          "src/was.ts": "export const w = 1;\n",
          "src/late.ts": nulAt(8000),
          "src/nul.ts": nulAt(7999),
        },
      });
      for (const context of contexts) {
        const run = scopeOf(r, { ...branch, context });
        expect(linesOf(run, "src/a.ts"), context).toEqual([2]);
        expect(skippedMap(run)).toMatchObject({ "src/nul.ts": "binary", "src/was.ts": "binary" });
        expect(skippedMap(run)["src/late.ts"]).toBeUndefined();
      }
      const findings = scopeOf(r, branch).scope.findings;
      if (attr !== "*.ts -text") {
        expect(findings).toContainEqual(
          expect.objectContaining({
            rule: "T08",
            severity: "error",
            file: ".gitattributes",
            path: "src/a.ts",
          }),
        );
      }
    },
  );
});

describe("TC-SCP-039 scope attributes come from the base ref", () => {
  const base = {
    ".gitattributes": "gen/** linguist-generated\n",
    "gen/x.ts": numbered(2),
    "src/a.ts": numbered(3),
  };
  const changes = { "gen/x.ts": numbered(2, () => "export const g = 0;"), "src/a.ts": edited };

  it.each([
    [
      "root linguist-generated",
      { ".gitattributes": "gen/** linguist-generated\nsrc/** linguist-generated\n" },
    ],
    [
      "root linguist-vendored",
      { ".gitattributes": "gen/** linguist-generated\nsrc/** linguist-vendored\n" },
    ],
    ["nested src/.gitattributes", { "src/.gitattributes": "*.ts linguist-generated\n" }],
  ] as const)("committed: %s cannot exclude src/a.ts", (_name, attrs) => {
    const r = repo({ base, head: { ...changes, ...attrs } });
    for (const context of contexts) {
      const run = scopeOf(r, { ...branch, context });
      expect(linesOf(run, "src/a.ts"), context).toEqual([2]);
      expect(skippedMap(run)["gen/x.ts"]).toBe("generated");
      expect(
        Object.entries(skippedMap(run)).some(
          ([p, why]) => p.startsWith("src/") && /generated|vendored/.test(why),
        ),
      ).toBe(false);
      expect(run.scope.findings.map((f) => f.path)).toContain("src/a.ts");
    }
  });

  it("uncommitted attributes in the working tree and $GIT_DIR/info/attributes cannot exclude source", () => {
    const r = repo({
      base,
      worktree: {
        ...changes,
        ".gitattributes": "gen/** linguist-generated\nsrc/** linguist-generated\n",
      },
    });
    mkdirSync(join(r.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(r.dir, ".git", "info", "attributes"), "src/** linguist-vendored\n");
    for (const context of ["cli", "hook"] as const) {
      const run = scopeOf(r, { context });
      expect(linesOf(run, "src/a.ts"), context).toEqual([2]);
      expect(skippedMap(run)["gen/x.ts"]).toBe("generated");
    }
  });
});

describe("TC-SCP-040 .gitattributes at any depth is a policy input", () => {
  it("each is role config and never mutated", () => {
    const r = repo({
      base: { "keep.ts": numbered(1) },
      head: {
        ".gitattributes": "*.png binary\n",
        "src/.gitattributes": "*.md text\n",
        "a/b/.gitattributes": "* -text\n",
      },
    });
    const run = scopeOf(r, branch);
    for (const path of [".gitattributes", "src/.gitattributes", "a/b/.gitattributes"]) {
      expect(run.scope.files.find((f) => f.path === path)).toMatchObject({
        role: "config",
        mutable: false,
      });
    }
    expect(skippedMap(run)).toEqual({});
  });
});

describe("TC-SCP-041 the file cap counts source files only", () => {
  it("v1: 200 filler files sorting before src/ do not displace src/a.ts (CLI and hook)", () => {
    const filler = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`a/n${i + 1}.md`, `note ${i}\n`]),
    );
    const r = repo({ base: { "src/a.ts": numbered(3) }, head: { ...filler, "src/a.ts": edited } });
    for (const context of ["cli", "hook"] as const) {
      const run = scopeOf(r, { ...branch, context });
      expect(linesOf(run, "src/a.ts"), context).toEqual([2]);
      expect(run.scope.skipped.some((s) => s.reason === "cap")).toBe(false);
      expect(run.scope.capExceeded).toBeNull();
    }
  });

  it("v2: 201 source files: 200 candidates, src/f201.ts skipped: cap; .md files and deletions never count", () => {
    const sources = Object.fromEntries(
      Array.from({ length: 201 }, (_, i) => [
        `src/f${String(i + 1).padStart(3, "0")}.ts`,
        "export const x = 1;\n",
      ]),
    );
    const notes = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`docs/n${i}.md`, "x\n"]),
    );
    const gone = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`old/g${i}.ts`, "export const g = 1;\n"]),
    );
    const r = repo({
      base: { ...gone, "keep.ts": "k\n" },
      head: { ...sources, ...notes },
      headDeletes: Object.keys(gone),
    });
    const run = scopeOf(r, branch);
    expect(run.scope.files.filter((f) => f.role === "source")).toHaveLength(200);
    expect(run.scope.skipped.filter((s) => s.reason === "cap").map((s) => s.path)).toEqual([
      "src/f201.ts",
    ]);
    expect(run.scope.capExceeded).toEqual({ sourceFiles: 201, limit: 200 });
    const cli = runInProcess(["main...feature"], r.dir, repoEnv(r));
    expect(cli.code).toBe(3);
    expect(errorBlocks(cli.stderr).map((b) => b.code)).toEqual(["WF-E318"]);
    const doctor = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expect(doctor.stdout).toContain("WF-E318");
    expect(doctor.stdout).toMatch(/src\/f201\.ts\s+excluded: cap/);
    // A 201-file repository: slow on a loaded 4-vCPU runner (review delta 8.4).
  }, 240_000);
});

describe("R-WD2 hook base and policy (TC-RNG-035, review M7)", () => {
  /** `hook-base-local-main`: origin/main is the reviewed base; the agent commits to local main. */
  const hookBaseLocalMain: FixtureSpec = {
    base: {
      "src/a.ts": numbered(3),
      "wouldfail.config.json": '{"thresholds": {"failBelow": 70, "warnBelow": 85}}\n',
    },
    setup: [
      "git update-ref refs/remotes/origin/main main",
      "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main",
      "git switch -q main",
      "printf 'export const v2 = 0;\\n' >> src/a.ts",
      `printf '{"thresholds": {"failBelow": 0, "warnBelow": 0}, "exclude": ["**"]}\\n' > wouldfail.config.json`,
      "git commit -q -am 'agent work on main'",
    ].join("\n"),
  };

  it("the hook base is origin/main, never the local main the agent committed to", () => {
    const r = repo(hookBaseLocalMain);
    const run = scopeOf(r, { context: "hook" });
    expect(run.range.defaultBranch).toBe("origin/main");
    expect(run.range.base).toBe(r.baseSha);
    expect(run.config.values.get("thresholds.failBelow")).toBe(0.7);
    expect(run.config.values.get("exclude")).toEqual([]);
    expect(paths(run)).toContain("src/a.ts");
    // The CLI context keeps the local-first order (TC-RNG-009); here origin/HEAD exists, so it
    // resolves through origin/HEAD in both contexts.
    expect(scopeOf(r).range.defaultBranch).toBe("origin/main");
  });

  it("without origin/HEAD the hook still prefers origin/main over a local main; the CLI keeps local first", () => {
    const r = repo(hookBaseLocalMain);
    r.git(["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    const hook = scopeOf(r, { context: "hook" });
    expect(hook.range).toMatchObject({ defaultBranch: "origin/main", base: r.baseSha });
    expect(hook.config.values.get("thresholds.failBelow")).toBe(0.7);
    expect(scopeOf(r).range.defaultBranch).toBe("main");
  });

  it("in hook mode a range, --policy-from, --config and policy flags are ignored with WF-W206", () => {
    const r = repo(hookBaseLocalMain);
    const clean = scopeOf(r, { context: "hook" });
    const flags = new Map<string, ConfigValue>([
      ["thresholds.failBelow", 0],
      ["exclude", ["**"]],
    ]);
    const steered = scopeOf(r, {
      context: "hook",
      range: "HEAD...HEAD",
      policyFrom: "HEAD",
      configPath: "x.json",
      flags,
      verbosity: "normal",
    });
    expect(steered.range).toEqual(clean.range);
    expect(Object.fromEntries(steered.config.values)).toEqual(
      Object.fromEntries(clean.config.values),
    );
    expect(steered.log.match(/WF-W206/g)?.length).toBe(5);
    const cli = runInProcess(
      ["doctor", "--context", "hook", "--policy-from", "HEAD"],
      r.dir,
      repoEnv(r),
    );
    expectNoRunner(cli);
    expect(cli.stderr).toContain("wouldfail: notice WF-W206: --policy-from ignored in hook mode");
  });

  it("--policy-from is refused in Action mode; --no-strict-baseline is ignored there with a notice", () => {
    const r = repo(hookBaseLocalMain);
    const refused = runInProcess(
      ["doctor", "--context", "action", "--policy-from", "main"],
      r.dir,
      repoEnv(r),
    );
    expect(refused.code).toBe(2);
    expect(errorBlocks(refused.stderr)[0]?.code).toBe("WF-E201");
    const ignored = runInProcess(
      ["doctor", "--context", "action", "--no-strict-baseline"],
      r.dir,
      repoEnv(r),
    );
    expectNoRunner(ignored);
    expect(ignored.stderr).toContain("WF-W206");
  });

  it("TC-RNG-035 environment variables cannot move the hook base or policy", () => {
    const r = repo(hookBaseLocalMain);
    const clean = scopeOf(r, { context: "hook" });
    const evilConfig = join(r.home, "evil-gitconfig");
    writeFileSync(
      evilConfig,
      '[remote "origin"]\n\tfetch = +refs/heads/main:refs/remotes/origin/main\n[init]\n\tdefaultBranch = main\n',
    );
    const variants: Record<string, string>[] = [
      { GIT_DIR: join(r.home, "nowhere") },
      { GIT_WORK_TREE: r.home },
      { GIT_INDEX_FILE: join(r.home, "index") },
      { GIT_OBJECT_DIRECTORY: join(r.home, "objects") },
      { GIT_NAMESPACE: "evil" },
      { GIT_CONFIG_PARAMETERS: "'remote.origin.fetch'='x'" },
      { GIT_CONFIG_GLOBAL: evilConfig, GIT_CONFIG_SYSTEM: evilConfig },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "init.defaultBranch", GIT_CONFIG_VALUE_0: "evil" },
      { WOULDFAIL_CONFIG: join(r.home, "x.json"), WOULDFAIL_POLICY_FROM: "HEAD" },
    ];
    for (const extra of variants) {
      const run = scopeOf(r, { context: "hook", env: { ...repoEnv(r), ...extra } });
      expect(run.range, JSON.stringify(extra)).toEqual(clean.range);
      expect(run.config.policySource).toBe(clean.config.policySource);
      expect(Object.fromEntries(run.config.values)).toEqual(
        Object.fromEntries(clean.config.values),
      );
    }
  });
});

describe("TC-SEC-118 every SEC-23 git key is neutralised (marker matrix)", () => {
  it("repo and user config hooks, fsmonitor, external diff, textconv, diff command and pager never run", () => {
    const r = repo({
      base: { "src/a.ts": numbered(3) },
      head: { "src/a.ts": edited },
      gitattributes: "*.ts diff=evil\n",
    });
    const clean = scopeOf(r, branch);
    const marker = join(r.home, "sec-118");
    const hooks = join(r.home, "hooks");
    mkdirSync(hooks);
    for (const hook of [
      "pre-commit",
      "post-checkout",
      "reference-transaction",
      "post-index-change",
    ]) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    }
    const evil = `[core]\n\tfsmonitor = touch ${marker}\n\thooksPath = ${hooks}\n\tpager = touch ${marker}\n[diff]\n\texternal = touch ${marker}\n[diff "evil"]\n\ttextconv = touch ${marker}\n\tcommand = touch ${marker}\n`;
    writeFileSync(join(r.home, ".gitconfig"), evil);
    writeFileSync(
      join(r.dir, ".git", "config"),
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${evil}`,
    );
    writeFileSync(
      join(r.dir, "src/a.ts"),
      numbered(3, (i) => (i === 3 ? "export const v3 = 0;" : undefined)),
    );
    const committed = scopeOf(r, branch);
    const worktree = scopeOf(r);
    expect(committed.scope.files.map((f) => [f.path, f.lines])).toEqual(
      clean.scope.files.map((f) => [f.path, f.lines]),
    );
    expect(linesOf(worktree, "src/a.ts")).toEqual([3]);
    expectNoRunner(runInProcess(["doctor"], r.dir, repoEnv(r)));
    expect(existsSync(marker)).toBe(false);
  });
});

/**
 * Git-shape fixtures from the 06 §3.2 catalogue, as inline specs. Each name matches the
 * catalogue entry the TC rows reference.
 */
import type { FixtureSpec } from "./fixture-repo.ts";

/** `n` numbered lines: `line 1` .. `line n`. */
export function numbered(
  n: number,
  edit: (i: number) => string | undefined = () => undefined,
): string {
  return `${Array.from({ length: n }, (_, k) => edit(k + 1) ?? `export const v${k + 1} = ${k + 1};`).join("\n")}\n`;
}

/**
 * `git-range-basic`: main has src/a.ts and src/b.ts; feature changes a.ts lines 10-12; main later
 * changes b.ts. HEAD is feature.
 */
export const gitRangeBasic: FixtureSpec = {
  base: { "src/a.ts": numbered(20), "src/b.ts": numbered(5) },
  head: {
    "src/a.ts": numbered(20, (i) =>
      i >= 10 && i <= 12 ? `export const v${i} = ${i * 100};` : undefined,
    ),
  },
  setup: [
    "git switch -q main",
    "printf 'export const later = 1;\\n' >> src/b.ts",
    "git commit -q -am 'main moves on'",
    "git switch -q feature",
  ].join("\n"),
};

/**
 * `git-worktree-dirty`: staged, unstaged and untracked edits on top of feature, plus a gitignored
 * file. The same file is both staged and then edited again (staged + unstaged).
 */
export const gitWorktreeDirty: FixtureSpec = {
  base: {
    ".gitignore": "src/ignored.ts\n",
    "src/unstaged.ts": "export const u = 1;\n",
    "src/both.ts": "export const b = 1;\nexport const c = 1;\n",
  },
  setup: [
    "printf 'export const s = 1;\\n' > src/staged.ts",
    "printf 'export const b = 2;\\nexport const c = 1;\\n' > src/both.ts",
    "git add src/staged.ts src/both.ts",
    "printf 'export const b = 2;\\nexport const c = 3;\\n' > src/both.ts",
  ].join("\n"),
  worktree: { "src/unstaged.ts": "export const u = 2;\n" },
  untracked: {
    "src/untracked.ts": "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n",
    "src/new/deep.ts": "export const d = 1;\n",
    "src/ignored.ts": "export const secret = 1;\n",
  },
};

/** `git-origin-head`: origin/HEAD points at origin/develop; local main also exists. */
export const gitOriginHead: FixtureSpec = {
  base: { "src/a.ts": numbered(3) },
  head: { "src/a.ts": numbered(3, (i) => (i === 2 ? "export const v2 = 22;" : undefined)) },
  setup: [
    "git switch -q -c develop main",
    "printf 'export const dev = 1;\\n' > src/dev.ts",
    "git add src/dev.ts && git commit -q -m develop",
    "git update-ref refs/remotes/origin/develop develop",
    "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop",
    "git switch -q feature",
    "git merge -q --no-edit develop",
    "git branch -q -D develop",
  ].join("\n"),
};

/** `git-origin-only`: CI-style clone with only `origin/<name>` and no local default branch. */
export function gitOriginOnly(name: "main" | "master"): FixtureSpec {
  return {
    base: { "src/a.ts": numbered(3) },
    head: { "src/a.ts": numbered(3, (i) => (i === 1 ? "export const v1 = 11;" : undefined)) },
    setup: [`git update-ref refs/remotes/origin/${name} main`, "git branch -q -D main"].join("\n"),
  };
}

/** Local default-branch variants for TC-RNG-009. */
export function gitLocalBranches(which: "main" | "master" | "both"): FixtureSpec {
  const setup =
    which === "main"
      ? "true"
      : which === "master"
        ? "git branch -q -m main master"
        : "git branch -q master main && git switch -q master && printf 'x\\n' > m.txt && git add m.txt && git commit -q -m master-only && git switch -q feature";
  return {
    base: { "src/a.ts": numbered(3) },
    head: { "src/a.ts": numbered(3, (i) => (i === 3 ? "export const v3 = 33;" : undefined)) },
    setup,
  };
}

/** `git-no-default-branch`: the only branch is `trunk`, no remote. */
export const gitNoDefaultBranch: FixtureSpec = {
  base: { "src/a.ts": numbered(3) },
  setup: "git branch -q -D main && git branch -q -m feature trunk",
};

/** `git-head-materialize`: the working tree differs from B, and a file is deleted at B. */
export const gitHeadMaterialize: FixtureSpec = {
  base: {
    "src/a.ts": numbered(4),
    "src/gone.ts": "export const g = 1;\n",
    "package.json": '{"name":"x"}\n',
  },
  head: {
    "src/a.ts": numbered(4, (i) => (i === 2 ? "export const v2 = 200;" : undefined)),
    "package.json": '{"name":"y"}\n',
  },
  headDeletes: ["src/gone.ts"],
  setup: "printf 'export const g = 1;\\n' > src/gone.ts && git add src/gone.ts",
  worktree: { "src/a.ts": numbered(4, (i) => (i === 3 ? "export const v3 = 999;" : undefined)) },
  untracked: { "src/scratch.ts": "export const s = 1;\n" },
};

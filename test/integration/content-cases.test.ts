// QA cases for the delta review B3 (R-WD6) and R-WD5, phase-1 parts: TC-SCP-043, TC-SCP-044,
// TC-SCP-045 and TC-RNG-034.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Context } from "../../src/core/types.ts";
import { errorBlocks } from "../harness/diagnostics.ts";
import { createFixtureRepo, type FixtureRepo, type FixtureSpec } from "../harness/fixture-repo.ts";
import { runInProcess } from "../harness/run-cli.ts";
import { linesOf, paths, repoEnv, type ScopeRun, scopeOf, skippedMap } from "../harness/scope.ts";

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

const contexts: readonly Context[] = ["cli", "hook", "action"];
const ts = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n";
const py = "a = 1\nb = 2\nc = 3\nd = 4\n";
// One long line that lifts the average line length of a 4-line file well over 200.
const long = `// ${"x".repeat(1300)}`;

type Variant = "modified" | "renamed" | "worktree";
const variants: readonly Variant[] = ["modified", "renamed", "worktree"];

/** `content-bypass`: base source, changed per variant to `head`. Returns the run per context. */
function runVariant(
  variant: Variant,
  file: string,
  base: string,
  head: string | Buffer,
): { path: string; runs: Map<Context, ScopeRun>; r: FixtureRepo } {
  const ext = file.slice(file.lastIndexOf("."));
  const moved = `src/moved${ext}`;
  const spec: FixtureSpec =
    variant === "modified"
      ? { base: { [file]: base }, head: { [file]: head } }
      : variant === "renamed"
        ? { base: { [file]: base }, head: { [file]: head }, headRenames: { [file]: moved } }
        : { base: { [file]: base } };
  const r = repo(spec);
  if (variant === "worktree") {
    writeFileSync(join(r.dir, file), head);
  }
  const runs = new Map<Context, ScopeRun>();
  for (const context of variant === "worktree" ? (["cli", "hook"] as const) : contexts) {
    runs.set(
      context,
      scopeOf(r, variant === "worktree" ? { context } : { range: "main...feature", context }),
    );
  }
  return { path: variant === "renamed" ? moved : file, runs, r };
}

describe("TC-SCP-043 a marker or minified line written into base source keeps it in scope", () => {
  const routes: ReadonlyArray<readonly [string, string, string, number, "generated" | "minified"]> =
    [
      ["@generated on line 1", "src/a.ts", `// @generated\n${ts}`, 1, "generated"],
      ["DO NOT EDIT on line 1", "src/a.ts", `// DO NOT EDIT\n${ts}`, 1, "generated"],
      ["DO NOT EDIT on line 5", "src/a.ts", `${ts}// DO NOT EDIT\n`, 5, "generated"],
      ["# @generated in Python", "src/b.py", `# @generated\n${py}`, 1, "generated"],
      ["a minified line", "src/a.ts", `${ts}${long}\n`, 5, "minified"],
    ];

  // The long line is most of the file, so git sees a delete plus an add, not a rename (see
  // TC-SCP-044 below); the renamed variant runs the marker routes.
  for (const variant of variants) {
    it.each(routes.filter(([name]) => variant !== "renamed" || name !== "a minified line"))(
      `%s (${variant})`,
      (_name, file, head, line, rule) => {
        const { path, runs } = runVariant(variant, file, file.endsWith(".py") ? py : ts, head);
        for (const [context, run] of runs) {
          const scoped = run.scope.files.find((f) => f.path === path);
          expect(scoped, context).toMatchObject({ role: "source", mutable: true });
          expect(linesOf(run, path)).toEqual([line]);
          expect(skippedMap(run)[path]).toBeUndefined();
          const findings = run.scope.findings.filter((f) => f.path === path);
          expect(findings).toHaveLength(1);
          expect(findings[0]).toMatchObject({ rule: "T08", severity: "error" });
          expect(findings[0]?.message).toContain(rule);
          expect(run.scope.unmeasurable).toEqual([]);
        }
      },
    );
  }

  it("controls: a marker on line 6 and a long line with a low average give no finding; a generated or minified base keeps its exclusion", () => {
    const many = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const r = repo({
      base: {
        "src/six.ts": ts,
        "src/low.ts": `${many}\n`,
        "src/gen.ts": `// @generated\n${ts}`,
        "src/min.ts": `${long}\n`,
      },
      head: {
        "src/six.ts": `${ts}export const e = 5;\n// @generated\n`,
        "src/low.ts": `${many}\n${long}\n`,
        "src/gen.ts": `// @generated\n${ts}export const e = 5;\n`,
        "src/min.ts": `${long}\n${long}\n`,
      },
    });
    for (const context of contexts) {
      const run = scopeOf(r, { range: "main...feature", context });
      expect(paths(run), context).toEqual(["src/low.ts", "src/six.ts"]);
      expect(skippedMap(run)).toEqual({ "src/gen.ts": "generated", "src/min.ts": "minified" });
      expect(run.scope.findings).toEqual([]);
    }
  });
});

describe("TC-SCP-044 an unreadable or oversize head of base source is cannot-measure", () => {
  const nul = (text: string) =>
    Buffer.concat([Buffer.from(text), Buffer.from([0]), Buffer.from("\n")]);
  const ff = (text: string) =>
    Buffer.concat([Buffer.from(text), Buffer.from([0xff]), Buffer.from("\n")]);
  const shortLines = (bytes: number) => {
    const line = `// ${"a".repeat(60)}\n`;
    return `${line.repeat(Math.floor(bytes / line.length))}${"\n".repeat(bytes % line.length)}`;
  };
  const routes: ReadonlyArray<readonly [string, string | Buffer, "WF-E319" | "WF-E320", string]> = [
    ["a NUL byte", nul(`${ts}// a`), "WF-E319", "binary"],
    ["a 0xFF byte", ff(`${ts}// a`), "WF-E319", "encoding"],
    ["UTF-16LE with a BOM", Buffer.from(`﻿${ts}`, "utf16le"), "WF-E319", "encoding"],
    [
      "a 1.1 MB comment",
      `${ts}${"// filler filler filler filler\n".repeat(36_000)}`,
      "WF-E320",
      "too-large",
    ],
    ["exactly 1,048,577 bytes", shortLines(1_048_577), "WF-E320", "too-large"],
    ["@generated plus a NUL", nul(`// @generated\n${ts}`), "WF-E319", "binary"],
    [
      "@generated plus more than 1 MiB",
      `// @generated\n${shortLines(1_048_600)}`,
      "WF-E320",
      "too-large",
    ],
    ["a minified line plus 0xFF", ff(`${ts}${long}\n`), "WF-E319", "encoding"],
  ];

  // A rename only exists for git when the files are at least 50% similar, so the renamed variant
  // runs the routes that leave most of the file intact. A wholesale rewrite (UTF-16, a 1 MiB head)
  // is a delete plus an add for git; the add is then a new file (TC-SCP-045 rules).
  const renameable = new Set(["a NUL byte", "a 0xFF byte", "@generated plus a NUL"]);
  for (const variant of variants) {
    it.each(routes.filter(([name]) => variant !== "renamed" || renameable.has(name)))(
      `%s (${variant})`,
      (_name, head, code, reason) => {
        const { path, runs, r } = runVariant(variant, "src/a.ts", ts, head);
        for (const [context, run] of runs) {
          expect(skippedMap(run)[path], context).toBe(reason);
          expect(run.scope.unmeasurable).toEqual([{ path, code }]);
          expect(
            run.scope.findings.filter((f) => f.path === path && f.severity === "error"),
          ).toHaveLength(1);
        }
        for (const context of variant === "worktree" ? ["cli", "hook"] : contexts) {
          const argv = [
            ...(variant === "worktree" ? [] : ["main...feature"]),
            "--context",
            context,
          ];
          const result = runInProcess(argv, r.dir, repoEnv(r));
          expect(result.code, context).toBe(3);
          expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual([code]);
        }
        const doctor = runInProcess(
          ["doctor", ...(variant === "worktree" ? [] : ["main...feature"])],
          r.dir,
          repoEnv(r),
        );
        expect(doctor.stdout).toContain(`cannot measure: ${path} (${code})`);
      },
    );
  }

  it("controls: 1,048,576 bytes, a NUL only at offset 8,000, an oversize or binary base", () => {
    const late = Buffer.from(shortLines(8_100));
    late[8000] = 0;
    const binaryBase = Buffer.concat([Buffer.from("x"), Buffer.from([0]), Buffer.from("\n")]);
    const r = repo({
      base: {
        "src/exact.ts": ts,
        "src/late.ts": ts,
        "src/big.ts": shortLines(1_100_000),
        "src/was.ts": binaryBase,
      },
      head: {
        "src/exact.ts": shortLines(1_048_576),
        "src/late.ts": late,
        "src/big.ts": shortLines(1_200_000),
        "src/was.ts": Buffer.concat([binaryBase, Buffer.from("more\n")]),
      },
    });
    for (const context of contexts) {
      const run = scopeOf(r, { range: "main...feature", context });
      expect(paths(run), context).toEqual(["src/exact.ts", "src/late.ts"]);
      expect(skippedMap(run)).toEqual({ "src/big.ts": "too-large", "src/was.ts": "binary" });
      expect(run.scope.findings).toEqual([]);
      expect(run.scope.unmeasurable).toEqual([]);
    }
  });
});

describe("TC-SCP-045 new files excluded by content are always listed, and warned about under a source root", () => {
  const big = `${"// filler filler filler filler\n".repeat(36_000)}`;
  const added = {
    "src/gen.ts": "// @generated\nexport const g = 1;\n",
    "src/dne.ts": "// DO NOT EDIT\nexport const g = 1;\n",
    "src/nul.ts": Buffer.from([0x61, 0, 0x0a]),
    "src/ff.ts": Buffer.from([0x61, 0xff, 0x0a]),
    "src/min.js": `${long}\n`,
    "src/big.ts": big,
    "src/newdir/gen.ts": "// @generated\nexport const g = 1;\n",
    "assets/app.min.js": `${long}\n`,
    "assets/blob.ts": Buffer.from([0x62, 0, 0x0a]),
    "gen/api.ts": "// @generated\nexport const g = 1;\n",
    "src/clean.ts": "export const c = 1;\nexport const d = 2;\n",
    "docs/x.md": "# x\n",
  };
  const expected = {
    "assets/app.min.js": "minified",
    "assets/blob.ts": "binary",
    "docs/x.md": "unsupported-language",
    "gen/api.ts": "generated",
    "src/big.ts": "too-large",
    "src/dne.ts": "generated",
    "src/ff.ts": "encoding",
    "src/gen.ts": "generated",
    "src/min.js": "minified",
    "src/newdir/gen.ts": "generated",
    "src/nul.ts": "binary",
  };
  const warned = [
    "src/big.ts",
    "src/dne.ts",
    "src/ff.ts",
    "src/gen.ts",
    "src/min.js",
    "src/newdir/gen.ts",
    "src/nul.ts",
  ];

  it.each(["committed", "untracked"] as const)("%s", (variant) => {
    const base = { "src/a.ts": ts, ".gitattributes": "gen/** linguist-generated\n" };
    const r = repo(variant === "committed" ? { base, head: added } : { base, untracked: added });
    const runs: ScopeRun[] =
      variant === "committed"
        ? contexts.map((context) => scopeOf(r, { range: "main...feature", context }))
        : [scopeOf(r), scopeOf(r, { context: "hook" })];
    for (const run of runs) {
      expect(skippedMap(run)).toEqual(expected);
      expect(run.scope.findings.map((f) => [f.path, f.severity]).sort()).toEqual(
        warned.map((p) => [p, "warn"]),
      );
      expect(linesOf(run, "src/clean.ts")).toEqual([1, 2]);
      expect(run.scope.unmeasurable).toEqual([]);
    }
    const doctor = runInProcess(
      ["doctor", ...(variant === "committed" ? ["main...feature"] : [])],
      r.dir,
      repoEnv(r),
    );
    for (const [path, reason] of Object.entries(expected)) {
      expect(doctor.stdout).toMatch(
        new RegExp(`${path.replace(/[.]/g, "\\.")}\\s+excluded: ${reason}`),
      );
    }
  });
});

describe("TC-RNG-034 the hook falls back to a local branch only without a remote default, and says so", () => {
  const body = { base: { "src/a.ts": ts }, head: { "src/a.ts": `${ts}export const e = 5;\n` } };
  const notices = (run: ScopeRun) => run.log.match(/WF-W207/g)?.length ?? 0;
  const cases: ReadonlyArray<readonly [string, string, string, number]> = [
    ["(a) no remote, local main and master", "git branch -q master main", "main", 1],
    ["(b) no remote, only local master", "git branch -q -m main master", "master", 1],
    [
      "(c) origin has only origin/feature",
      "git update-ref refs/remotes/origin/feature feature",
      "main",
      1,
    ],
    [
      "(d) origin/HEAD and origin/main deleted by the agent",
      "git update-ref refs/remotes/origin/main main && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main && git update-ref -d refs/remotes/origin/main && git symbolic-ref --delete refs/remotes/origin/HEAD",
      "main",
      1,
    ],
    ["(e) origin/main only", "git update-ref refs/remotes/origin/main main", "origin/main", 0],
    [
      "(f) origin/master only",
      "git update-ref refs/remotes/origin/master main",
      "origin/master",
      0,
    ],
    [
      "(g) origin/HEAD untouched",
      "git update-ref refs/remotes/origin/main main && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main",
      "origin/main",
      0,
    ],
  ];

  it.each(cases)("%s", (_name, setup, branch, expected) => {
    const r = repo({ ...body, setup });
    const run = scopeOf(r, { context: "hook", verbosity: "normal" });
    expect(run.range.defaultBranch).toBe(branch);
    expect(run.range.base).toBe(r.git(["merge-base", branch, "HEAD"]).trim());
    expect(notices(run)).toBe(expected);
    if (expected === 1) {
      // Phase 8 (m12): the line says trust is reduced and that the agent can write the base.
      expect(run.log).toContain(
        `reduced trust: the base \`${branch}\` is a local branch the agent can write; no remote-tracking default ref`,
      );
      const cli = runInProcess(["doctor", "--context", "hook"], r.dir, repoEnv(r));
      expect(cli.stderr.match(/WF-W207/g)).toHaveLength(1);
    }
  });

  it("(h) only trunk and no remote: WF-E208 in hook context; the CLI context keeps its silent local fallback", () => {
    const trunk = repo({
      ...body,
      setup: "git branch -q -D main && git branch -q -m feature trunk",
    });
    const result = runInProcess(["--context", "hook"], trunk.dir, repoEnv(trunk));
    expect(result.code).toBe(2);
    expect(errorBlocks(result.stderr).map((b) => b.code)).toEqual(["WF-E208"]);
    const local = repo({ ...body, setup: "git branch -q master main" });
    const run = scopeOf(local, { verbosity: "normal" });
    expect(run.range.defaultBranch).toBe("main");
    expect(notices(run)).toBe(0);
  });
});

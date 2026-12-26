// DIF: diff parsing on real repositories (06a), N-W40-1/2 (W-40), TC-SEC-035, TC-SEC-080.
import { existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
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
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

describe("changed lines", () => {
  it("TC-DIF-001 pure deletion yields no target lines; a deleted file is tamper input only", () => {
    const r = repo({
      base: { "src/a.ts": numbered(6), "src/old.ts": numbered(2) },
      head: {
        "src/a.ts": numbered(6)
          .split("\n")
          .filter((_, i) => i !== 2 && i !== 3)
          .join("\n"),
      },
      headDeletes: ["src/old.ts"],
    });
    const run = scopeOf(r, branch);
    expect(linesOf(run, "src/a.ts")).toEqual([]);
    expect(run.scope.files.find((f) => f.path === "src/a.ts")?.changedLines).toBe(0);
    expect(paths(run)).not.toContain("src/old.ts");
    expect(run.scope.deleted).toEqual(["src/old.ts"]);
  });

  it("TC-DIF-003 long-function: an edit on line 20 of a 100-line function is exactly line 20 (anchor overlap is asserted in Phase 2)", () => {
    const body = (i: number) =>
      i === 1 ? "export function f(x: number) {" : i === 100 ? "}" : `  x = x + ${i};`;
    const r = repo({
      base: { "src/long.ts": numbered(100, body) },
      head: { "src/long.ts": numbered(100, (i) => (i === 20 ? "  x = x - 20;" : body(i))) },
    });
    expect(linesOf(scopeOf(r, branch), "src/long.ts")).toEqual([20]);
  });

  it("TC-DIF-006 a binary file is skipped: binary", () => {
    const r = repo({
      base: { "img/logo.png": PNG },
      head: { "img/logo.png": Buffer.concat([PNG, Buffer.from([0, 1])]) },
    });
    expect(skippedMap(scopeOf(r, branch))).toEqual({ "img/logo.png": "binary" });
  });

  it("TC-DIF-007 rename with and without edits", () => {
    const body = numbered(20);
    const r = repo({
      base: {
        "src/pure.ts": body,
        "src/edited.ts": numbered(20, (i) => `export const e${i} = ${i};`),
      },
      head: {
        "src/edited.ts": numbered(20, (i) =>
          i === 7 ? "export const e7 = 700;" : `export const e${i} = ${i};`,
        ),
      },
      headRenames: { "src/pure.ts": "lib/pure.ts", "src/edited.ts": "lib/edited.ts" },
    });
    const run = scopeOf(r, branch);
    expect(paths(run)).toEqual(["lib/edited.ts", "lib/pure.ts"]);
    expect(linesOf(run, "lib/pure.ts")).toEqual([]);
    expect(linesOf(run, "lib/edited.ts")).toEqual([7]);
    expect(run.scope.files.find((f) => f.path === "lib/edited.ts")?.oldPath).toBe("src/edited.ts");
  });

  it("TC-DIF-008 a rewrite below 50% similarity is a delete plus an add", () => {
    const r = repo({
      base: { "src/x.ts": numbered(10) },
      head: { "src/y.ts": numbered(10, (i) => (i <= 7 ? `export const w${i} = 0;` : undefined)) },
      headDeletes: ["src/x.ts"],
    });
    const run = scopeOf(r, branch);
    expect(run.scope.deleted).toEqual(["src/x.ts"]);
    expect(linesOf(run, "src/y.ts")).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
  });

  it("TC-DIF-024 a mode-only change has 0 changed lines", () => {
    const r = repo({
      base: { "bin/run.js": "console.log(1);\n" },
      head: { "bin/run.js": { content: "console.log(1);\n", mode: 0o755 } },
    });
    expect(linesOf(scopeOf(r, branch), "bin/run.js")).toEqual([]);
  });

  it("TC-DIF-022 an empty new file has 0 lines; a whitespace-only change counts", () => {
    const r = repo({
      base: { "src/w.ts": "const a = 1;\n" },
      head: { "src/e.ts": "", "src/w.ts": "const  a = 1;\n" },
    });
    const run = scopeOf(r, branch);
    expect(linesOf(run, "src/e.ts")).toEqual([]);
    expect(linesOf(run, "src/w.ts")).toEqual([1]);
  });
});

describe("paths and modes", () => {
  it("TC-DIF-009 / TC-SEC-080 quoted and exotic paths are decoded once", () => {
    const names = [
      "é.ts",
      "a b.ts",
      "t\tab.ts",
      'q"uote.ts',
      "back\\slash.ts",
      "new\nline.ts",
      "日本.py",
    ];
    const r = repo({
      base: { "keep.ts": "k\n" },
      head: Object.fromEntries(names.map((n) => [`src/${n}`, "export const x = 1;\n"])),
    });
    const run = scopeOf(r, branch);
    expect([...paths(run)].sort()).toEqual(names.map((n) => `src/${n}`).sort());
    for (const name of names) {
      expect(linesOf(run, `src/${name}`)).toEqual([1]);
    }
  });

  it("TC-DIF-011 hostile user diff config is neutralised", () => {
    const spec: FixtureSpec = {
      base: { "src/a.ts": numbered(5), "src/é.ts": numbered(3) },
      head: {
        "src/a.ts": numbered(5, (i) => (i === 4 ? "export const v4 = 0;" : undefined)),
        "src/é.ts": numbered(3, (i) => (i === 1 ? "export const v1 = 0;" : undefined)),
      },
      headRenames: {},
    };
    const clean = scopeOf(repo(spec), branch);
    const hostile = repo({
      ...spec,
      gitconfig:
        "[diff]\n\tnoprefix = true\n\tmnemonicPrefix = true\n\trenames = copies\n\trelative = true\n\tinterHunkContext = 10\n\tsuppressBlankEmpty = true\n\tcontext = 9\n[color]\n\tui = always\n[core]\n\tquotePath = true\n",
    });
    writeFileSync(
      join(hostile.home, ".gitconfig"),
      "[diff]\n\tnoprefix = true\n\texternal = false\n[color]\n\tdiff = always\n[core]\n\tquotePath = true\n\tpager = false\n",
    );
    const run = scopeOf(hostile, branch);
    expect(run.scope.files.map((f) => [f.path, f.lines])).toEqual(
      clean.scope.files.map((f) => [f.path, f.lines]),
    );
  });

  it("TC-DIF-012 / TC-DIF-027 / TC-SEC-031 symlinks (tracked and untracked) and submodules are skipped", () => {
    const r = repo({
      base: { "src/a.ts": "export const a = 1;\n" },
      head: { "src/link.ts": { symlink: "a.ts" } },
      gitlinks: { base: { "vendor/lib": "1".repeat(40) }, head: { "vendor/lib": "2".repeat(40) } },
      untracked: { "src/loose.ts": { symlink: "/etc/passwd" } },
    });
    expect(skippedMap(scopeOf(r, branch))).toEqual({
      "src/link.ts": "symlink",
      "vendor/lib": "submodule",
    });
    // In the working-tree range the uninitialised fixture submodule shows no change; the tracked
    // and untracked symlinks are both skipped.
    // Review m1: the uninitialised submodule (no directory) is still reported as a submodule.
    expect(skippedMap(scopeOf(r))).toEqual({
      "src/link.ts": "symlink",
      "src/loose.ts": "symlink",
      "vendor/lib": "submodule",
    });
  });

  it("TC-DIF-013 a nested repository's contents are never scanned", () => {
    const r = repo({
      base: { "a.ts": "a\n" },
      setup: "mkdir -p nested && cd nested && git init -q && printf 'x\\n' > inner.ts",
    });
    const run = scopeOf(r);
    expect(paths(run).some((p) => p.startsWith("nested/"))).toBe(false);
    expect(run.scope.skipped.every((s) => !s.path.startsWith("nested/"))).toBe(true);
  });
});

describe("B1: type changes and quoted renames (phase 1 review)", () => {
  it("TC-DIF-028 / TC-DIF-012 file to symlink and back: skipped: symlink / scoped, never exit 4, committed and in the working tree", () => {
    const r = repo({
      base: {
        "src/f.ts": "export const f = 1;\n",
        "src/l.ts": { symlink: "f.ts" },
        "src/m.ts": "export const m = 1;\n",
      },
      head: {
        "src/f.ts": { symlink: "m.ts" },
        "src/l.ts": numbered(5),
      },
    });
    const run = scopeOf(r, branch);
    expect(skippedMap(run)).toEqual({ "src/f.ts": "symlink" });
    expect(linesOf(run, "src/l.ts")).toEqual([1, 2, 3, 4, 5]);
    expect(run.scope.files.filter((f) => f.path === "src/l.ts")).toHaveLength(1);
    r.git(["checkout", "-q", "main"]);
    rmSync(join(r.dir, "src/m.ts"));
    writeFileSync(join(r.dir, "src/m.ts"), "x\n");
    rmSync(join(r.dir, "src/l.ts"));
    writeFileSync(join(r.dir, "src/l.ts"), "export const l = 3;\n");
    rmSync(join(r.dir, "src/f.ts"));
    symlinkSync("m.ts", join(r.dir, "src/f.ts"));
    const worktree = scopeOf(r);
    expect(skippedMap(worktree)).toEqual({ "src/f.ts": "symlink" });
    expect(linesOf(worktree, "src/l.ts")).toEqual([1]);
  });

  it("TC-DIF-029 / TC-DIF-007 / TC-DIF-009 / TC-SEC-080 pure renames of quoted names, committed and staged", () => {
    const names = [
      'q"x.ts',
      "back\\s.ts",
      "t\tab.ts",
      "a b.ts",
      "new\nl.ts",
      "c\u0001d.ts",
      "\u00e9t\u00e9.ts",
    ];
    const body = numbered(12);
    const r = repo({
      base: Object.fromEntries(names.map((n) => [`src/${n}`, body])),
      headRenames: Object.fromEntries(names.map((n) => [`src/${n}`, `lib/${n}`])),
    });
    const run = scopeOf(r, branch);
    expect([...paths(run)].sort()).toEqual(names.map((n) => `lib/${n}`).sort());
    for (const name of names) {
      expect(run.scope.files.find((f) => f.path === `lib/${name}`)).toMatchObject({
        oldPath: `src/${name}`,
        changedLines: 0,
      });
    }
    const edited = repo({
      base: { 'src/e"d.ts': body },
      head: { 'src/e"d.ts': numbered(12, (i) => (i === 4 ? "export const v4 = 0;" : undefined)) },
      headRenames: { 'src/e"d.ts': 'lib/e"d\u0001.ts' },
    });
    expect(linesOf(scopeOf(edited, branch), 'lib/e"d\u0001.ts')).toEqual([4]);
    r.git(["checkout", "-q", "main"]);
    for (const name of names) {
      r.git(["mv", "--", `src/${name}`, `src/moved-${name}`]);
    }
    expect([...paths(scopeOf(r))].sort()).toEqual(names.map((n) => `src/moved-${n}`).sort());
  });
});

describe("line endings and encodings (W-40)", () => {
  const crlf = (n: number, edit?: (i: number) => string | undefined) =>
    numbered(n, edit).replace(/\n/g, "\r\n");

  it("TC-DIF-014 CRLF files keep editor line numbering", () => {
    const r = repo({
      base: { "src/c.ts": crlf(8) },
      head: {
        "src/c.ts": crlf(8, (i) => (i === 5 || i === 6 ? `export const v${i} = 0;` : undefined)),
      },
    });
    expect(linesOf(scopeOf(r, branch), "src/c.ts")).toEqual([5, 6]);
  });

  it("N-W40-1 CRLF + BOM: exact lines; BOM-only and EOL-only changes give 0 changed lines", () => {
    const bom = "﻿";
    const r = repo({
      base: {
        "src/both.ts": bom + crlf(5),
        "src/bomonly.ts": numbered(3),
        "src/eolonly.ts": numbered(3),
        "src/first.js": bom + crlf(3),
      },
      head: {
        "src/both.ts":
          bom + crlf(5, (i) => (i === 1 || i === 4 ? `export const v${i} = 0;` : undefined)),
        "src/bomonly.ts": bom + numbered(3),
        "src/eolonly.ts": crlf(3),
        "src/first.js": crlf(3),
      },
    });
    const run = scopeOf(r, branch);
    expect(linesOf(run, "src/both.ts")).toEqual([1, 4]);
    expect(linesOf(run, "src/bomonly.ts") ?? []).toEqual([]);
    expect(linesOf(run, "src/eolonly.ts") ?? []).toEqual([]);
    expect(linesOf(run, "src/first.js") ?? []).toEqual([]);
    expect(paths(run).filter((p) => p === "src/both.ts")).toHaveLength(1);
  });

  it("TC-DIF-015 core.autocrlf=true and mixed endings create no phantom lines", () => {
    const r = repo({
      base: { "src/m.ts": "a\r\nb\nc\r\n" },
      head: { "src/m.ts": "a\r\nB\nc\r\n" },
      gitconfig: "[core]\n\tautocrlf = true\n",
    });
    expect(linesOf(scopeOf(r, branch), "src/m.ts")).toEqual([2]);
  });

  it("N-W40-2 non-UTF-8 sources are skipped: encoding, with no replacement characters in output", () => {
    const latin1 = Buffer.from("export const café = 1;\n", "latin1");
    const r = repo({
      base: { "src/keep.ts": "export const k = 1;\n" },
      head: {
        "src/latin.ts": latin1,
        "src/latin.js": latin1,
        "src/wide.ts": Buffer.from("﻿export const w = 1;\n", "utf16le"),
        "src/bad.mjs": Buffer.from([0x65, 0x78, 0xff, 0x0a]),
        "src/ok.ts": "export const ok = 'é';\n",
      },
    });
    const run = scopeOf(r, branch);
    expect(skippedMap(run)).toEqual({
      "src/bad.mjs": "encoding",
      "src/latin.js": "encoding",
      "src/latin.ts": "encoding",
      "src/wide.ts": "encoding",
    });
    expect(paths(run)).toEqual(["src/ok.ts"]);
    const doctor = runInProcess(["doctor", "main...feature"], r.dir, repoEnv(r));
    expectNoRunner(doctor);
    expect(`${doctor.stdout}${doctor.stderr}`).not.toContain("�");
  });
});

describe("hostile repository config (SEC-23)", () => {
  it("review M1: filter drivers (clean, smudge, process, required) never run, and a missing tool cannot fail the diff", () => {
    const r = repo({
      base: { "src/a.ts": numbered(3), "src/b.ts": numbered(3) },
      head: { "src/a.ts": numbered(3, (i) => (i === 1 ? "export const v1 = 0;" : undefined)) },
      gitattributes: "*.ts filter=evil\nsrc/b.ts filter=lfs\n",
    });
    const marker = join(r.home, "filter-ran");
    r.git(["config", "filter.evil.clean", `touch ${marker}; cat`]);
    r.git(["config", "filter.evil.smudge", `touch ${marker}; cat`]);
    r.git(["config", "filter.evil.process", `sh -c 'touch ${marker}'`]);
    r.git(["config", "filter.evil.required", "true"]);
    r.git(["config", "filter.lfs.clean", "git-lfs-not-installed clean -- %f"]);
    r.git(["config", "filter.lfs.required", "true"]);
    writeFileSync(
      join(r.dir, "src/b.ts"),
      numbered(3, (i) => (i === 3 ? "export const v3 = 0;" : undefined)),
    );
    const run = scopeOf(r);
    expect(linesOf(run, "src/a.ts")).toEqual([1]);
    expect(linesOf(run, "src/b.ts")).toEqual([3]);
    expect(existsSync(marker)).toBe(false);
  });
  it("TC-SEC-035 textconv, external diff, fsmonitor and hooks never run", () => {
    const marker = join(
      repos.length > 0 ? (repos[0]?.home ?? "/tmp") : "/tmp",
      `wf-pwned-${process.pid}`,
    );
    rmSync(marker, { force: true });
    const r = repo({
      base: { "src/a.ts": numbered(3) },
      head: { "src/a.ts": numbered(3, (i) => (i === 2 ? "export const v2 = 0;" : undefined)) },
      gitattributes: "*.ts diff=evil\n",
      gitconfig: `[diff "evil"]\n\ttextconv = touch ${marker}\n\tcommand = touch ${marker}\n[diff]\n\texternal = touch ${marker}\n[core]\n\tfsmonitor = touch ${marker}\n\tpager = touch ${marker}\n`,
    });
    writeFileSync(join(r.home, ".gitconfig"), `[diff "evil"]\n\ttextconv = touch ${marker}\n`);
    // The harness's own git calls (add, commit) honour core.fsmonitor, so clear the marker first.
    rmSync(marker, { force: true });
    const run = scopeOf(r, branch);
    expect(linesOf(run, "src/a.ts")).toEqual([2]);
    const doctor = runInProcess(["doctor"], r.dir, repoEnv(r));
    expectNoRunner(doctor);
    expect(existsSync(marker)).toBe(false);
  });
});

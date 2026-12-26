import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeTreeFs } from "../../../src/core/fs-port.ts";
import type { TreeFs } from "../../../src/core/ports.ts";
import { isRootPath, type OwnerRecord } from "../../../src/sandbox/cleanup.ts";
import {
  normalizeAbs,
  packageDirs,
  SeedTooLarge,
  sandboxLinkTarget,
  seedFiles,
} from "../../../src/sandbox/seed.ts";
import {
  createRunSpace,
  removeRunSpace,
  resetSandbox,
  seedSandbox,
} from "../../../src/sandbox/space.ts";
import { SandboxWriter, UnsafeSandboxPath } from "../../../src/sandbox/write.ts";

const TMP = realpathSync(tmpdir());
let counter = 0;
const random = () => `r${process.pid}x${counter++}`;

const owner = (pid = process.pid, reaper: OwnerRecord["reaper"] = null): OwnerRecord => ({
  magic: "wf1",
  pid,
  uid: process.getuid?.() ?? 0,
  startedAt: "2026-12-11T00:00:00.000Z",
  version: "0.0.0",
  runId: "test",
  reaper,
});

let made: string[] = [];
afterEach(() => {
  for (const path of made) {
    rmSync(path, { recursive: true, force: true });
  }
  made = [];
});

function repoFixture(): string {
  const repo = realpathSync(mkdtempSync(join(TMP, "repo-")));
  made.push(repo);
  const outside = realpathSync(mkdtempSync(join(TMP, "outside-")));
  made.push(outside);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "lib2"));
  mkdirSync(join(repo, "test", "fixtures"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "lib2", "x.ts"), "export const x = 2;\n");
  writeFileSync(join(repo, "test", "fixtures", "data.json"), '{"ok":true}\n');
  writeFileSync(join(repo, "package.json"), "{}\n");
  writeFileSync(join(repo, ".env"), "SECRET=hunter2\n");
  symlinkSync("../lib2", join(repo, "src", "lib"));
  symlinkSync(outside, join(repo, "src", "vendor-abs"));
  symlinkSync(`../../${outside.split("/").pop()}`, join(repo, "src", "vendor"));
  // node_modules: a real package, a scoped package, a workspace link, a cache dir.
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(repo, "node_modules", "@scope", "pkg"), { recursive: true });
  mkdirSync(join(repo, "node_modules", ".vite"), { recursive: true });
  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(repo, "packages", "shared", "dist"), { recursive: true });
  writeFileSync(join(repo, "packages", "shared", "package.json"), "{}\n");
  writeFileSync(join(repo, "packages", "shared", "index.ts"), "export const s = 3;\n");
  symlinkSync("../packages/shared", join(repo, "node_modules", "shared"));
  return repo;
}

const FILES = [
  "package.json",
  "src/a.ts",
  "src/lib",
  "src/vendor",
  "src/vendor-abs",
  "lib2/x.ts",
  "test/fixtures/data.json",
  "packages/shared/package.json",
  "packages/shared/index.ts",
];

describe("seeding (02 §2.5, SEC-21, premortem M2, M9)", () => {
  it("TC-CLN-014: a node_modules symlink in the seed list is replaced by the mirror", () => {
    const repo = realpathSync(mkdtempSync(join(TMP, "repo-")));
    const shared = realpathSync(mkdtempSync(join(TMP, "shared-nm-")));
    made.push(repo, shared);
    mkdirSync(join(shared, "dep"));
    writeFileSync(join(shared, "dep", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(repo, "package.json"), "{}\n");
    symlinkSync(shared, join(repo, "node_modules"));
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    // `node_modules` is untracked and not ignored here, so it is in the seed list.
    seedSandbox(
      nodeTreeFs,
      sandbox,
      { repo, files: ["package.json", "node_modules"], mutated: [] },
      random,
    );
    const nm = join(sandbox.dir, "node_modules");
    expect(lstatSync(nm).isDirectory()).toBe(true);
    expect(lstatSync(join(nm, "dep")).isSymbolicLink()).toBe(true);
    writeFileSync(join(nm, "poke.txt"), "x");
    expect(existsSync(join(shared, "poke.txt"))).toBe(false);
    removeRunSpace(nodeTreeFs, space);
  });

  it("TC-EXE-001, TC-EXE-002, TC-EXE-003: copies the listed files only, never hardlinks, mirrors node_modules", () => {
    const repo = repoFixture();
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    seedSandbox(nodeTreeFs, sandbox, { repo, files: FILES, mutated: ["src/a.ts"] }, random);
    const dir = sandbox.dir;
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    const original = statSync(join(repo, "src", "a.ts"));
    const copy = statSync(join(dir, "src", "a.ts"));
    expect(copy.ino).not.toBe(original.ino);
    expect(original.nlink).toBe(1);
    // node_modules is a real directory of symlinks; caches start absent.
    expect(lstatSync(join(dir, "node_modules")).isDirectory()).toBe(true);
    expect(lstatSync(join(dir, "node_modules", "dep")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, "node_modules", "@scope")).isDirectory()).toBe(true);
    expect(lstatSync(join(dir, "node_modules", "@scope", "pkg")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, "node_modules", ".bin")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "node_modules", ".vite"))).toBe(false);
    // TC-SEL-022: the workspace link points at the sandbox copy; its dist at the original.
    expect(readlinkSync(join(dir, "node_modules", "shared"))).toBe(join(dir, "packages", "shared"));
    expect(readlinkSync(join(dir, "packages", "shared", "dist"))).toBe(
      join(repo, "packages", "shared", "dist"),
    );
    expect(space.control).not.toBe(sandbox.root);
    expect(isRootPath(space.control, TMP)).toBe(true);
    removeRunSpace(nodeTreeFs, space);
    expect(existsSync(sandbox.root)).toBe(false);
    expect(existsSync(join(repo, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("N-PM-16: relative symlinks keep their original realpath; inside ones point at the copy", () => {
    const repo = repoFixture();
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    seedSandbox(nodeTreeFs, sandbox, { repo, files: FILES, mutated: [] }, random);
    const dir = sandbox.dir;
    expect(realpathSync(join(dir, "src", "vendor"))).toBe(
      realpathSync(join(repo, "src", "vendor")),
    );
    expect(realpathSync(join(dir, "src", "vendor-abs"))).toBe(
      realpathSync(join(repo, "src", "vendor-abs")),
    );
    expect(realpathSync(join(dir, "src", "lib"))).toBe(join(dir, "lib2"));
    for (const name of ["vendor", "vendor-abs", "lib"]) {
      expect(
        realpathSync(join(dir, "src", name)).startsWith(`${sandbox.root}/`) ||
          !realpathSync(join(dir, "src", name)).startsWith(`${TMP}/tmp-`),
      ).toBe(true);
    }
  });

  it("link targets resolve against the original location", () => {
    expect(sandboxLinkTarget("/r", "/s/w", "a/b", "../c")).toBe("/s/w/c");
    expect(sandboxLinkTarget("/r", "/s/w", "a/b", "../../x")).toBe("/x");
    expect(sandboxLinkTarget("/r", "/s/w", "a/b", "/r/q")).toBe("/s/w/q");
    expect(sandboxLinkTarget("/r", "/s/w", "a/b", "/r")).toBe("/s/w");
    expect(sandboxLinkTarget("/r", "/s/w", "b", "../../../../..")).toBe("/");
    expect(normalizeAbs("/a/./b/../c")).toBe("/a/c");
    expect(normalizeAbs("/..")).toBeNull();
  });

  it("refuses unsafe paths and too-large seeds", () => {
    const repo = repoFixture();
    const dir = realpathSync(mkdtempSync(join(TMP, "seed-")));
    made.push(dir);
    const result = seedFiles(
      { fs: nodeTreeFs, repo, dir, files: ["../escape", ".git/config"] },
      new Map(),
    );
    expect(result.files).toBe(0);
    expect(result.skipped).toEqual(["../escape", ".git/config"]);
    const many = Array.from({ length: 200_001 }, (_, i) => `f${i}`);
    expect(() => seedFiles({ fs: nodeTreeFs, repo, dir, files: many }, new Map())).toThrow(
      SeedTooLarge,
    );
  });

  it("finds package dirs for node_modules mirroring", () => {
    expect(
      packageDirs(["package.json", "a/b/package.json", "node_modules/x/package.json"]),
    ).toEqual(["", "a/b"]);
  });
});

describe("mutant writes (TC-EXE-009)", () => {
  function auditFs(log: string[]): TreeFs {
    return {
      ...nodeTreeFs,
      lstat: (p) => {
        log.push(`lstat ${p}`);
        return nodeTreeFs.lstat(p);
      },
      utimes: (p, s) => {
        log.push(`utimes ${s}`);
        nodeTreeFs.utimes(p, s);
      },
      rename: (a, b) => {
        log.push(`rename ${a.split("/").pop()} ${b.split("/").pop()}`);
        nodeTreeFs.rename(a, b);
      },
    };
  }

  it("lstats every component, writes temp+rename, and uses mtimes max(ceil(now), last+1)", () => {
    const dir = realpathSync(mkdtempSync(join(TMP, "w-")));
    made.push(dir);
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "x");
    const log: string[] = [];
    let now = 1000_400;
    const writer = new SandboxWriter({
      fs: auditFs(log),
      dir,
      mutable: ["src/a.ts"],
      maxOriginalMtimeSec: 1000.4,
      manifest: new Map(),
      random,
      randomInt: () => 0,
      nowMs: () => now,
    });
    for (let n = 0; n < 3; n++) {
      writer.write("src/a.ts", Buffer.from(`v${n}`));
      writer.refresh();
      expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe(`v${n}`);
    }
    // The clock stands still: each batch is one second past the last.
    expect(log.filter((l) => l.startsWith("utimes"))).toEqual(
      [1002, 1003, 1004].map((s) => `utimes ${s}`),
    );
    now = 2000_001;
    // Nothing staged: the run gets the original (randomInt 0 means no padding here).
    writer.refresh();
    expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe("x");
    expect(Math.round(statSync(join(dir, "src", "a.ts")).mtimeMs / 1000)).toBe(2001);
    expect(log).toContain(`lstat ${dir}/src`);
    expect(log).toContain(`lstat ${dir}/src/a.ts`);
    expect(log.some((l) => /^rename \..*\.tmp a\.ts$/.test(l))).toBe(true);
  });

  it("refuses a symlink target or a symlinked parent (SEC-20)", () => {
    const dir = realpathSync(mkdtempSync(join(TMP, "w-")));
    const outside = realpathSync(mkdtempSync(join(TMP, "o-")));
    made.push(dir, outside);
    writeFileSync(join(outside, "victim.ts"), "keep");
    symlinkSync(join(outside, "victim.ts"), join(dir, "a.ts"));
    symlinkSync(outside, join(dir, "linked"));
    const one = (rel: string) =>
      new SandboxWriter({
        fs: nodeTreeFs,
        dir,
        mutable: [rel],
        maxOriginalMtimeSec: 0,
        manifest: new Map(),
        random,
      });
    expect(() => one("a.ts").refresh()).toThrow(UnsafeSandboxPath);
    expect(() => one("linked/victim.ts").refresh()).toThrow(UnsafeSandboxPath);
    expect(() => one("../x").refresh()).toThrow(UnsafeSandboxPath);
    expect(readFileSync(join(outside, "victim.ts"), "utf8")).toBe("keep");
  });
});

describe("reseeding between mutants (premortem M1, N-PM-14, TC-EXE-045)", () => {
  it("removes created files and restores changed, replaced and deleted ones", () => {
    const repo = repoFixture();
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    seedSandbox(
      nodeTreeFs,
      sandbox,
      {
        repo,
        files: FILES,
        mutated: ["src/a.ts"],
        materialize: (dir) => {
          writeFileSync(join(dir, "src", "a.ts"), "export const a = 42;\n");
          return { written: ["src/a.ts"], deleted: [] };
        },
      },
      random,
    );
    const dir = sandbox.dir;
    writeFileSync(join(dir, "test", "fixtures", "data.json"), "corrupt");
    writeFileSync(join(dir, "test.sqlite"), "db");
    mkdirSync(join(dir, "made", "deep"), { recursive: true });
    rmSync(join(dir, "lib2"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "changed");
    writeFileSync(join(sandbox.temp, "junk"), "x");
    const report = resetSandbox(nodeTreeFs, repo, sandbox);
    expect([...report.removed].sort()).toEqual(["made", "test.sqlite"]);
    expect(report.restored).toContain("test/fixtures/data.json");
    expect(readFileSync(join(dir, "test", "fixtures", "data.json"), "utf8")).toBe('{"ok":true}\n');
    expect(readFileSync(join(dir, "lib2", "x.ts"), "utf8")).toBe("export const x = 2;\n");
    expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe("export const a = 42;\n");
    expect(existsSync(join(sandbox.temp, "junk"))).toBe(false);
    // A second pass finds nothing to repair.
    const again = resetSandbox(nodeTreeFs, repo, sandbox);
    expect([again.removed, again.restored]).toEqual([[], []]);
    // TC-EXE-045: the whole working copy removed.
    rmSync(dir, { recursive: true });
    resetSandbox(nodeTreeFs, repo, sandbox);
    expect(readFileSync(join(dir, "src", "a.ts"), "utf8")).toBe("export const a = 42;\n");
    expect(lstatSync(join(dir, "node_modules", "dep")).isSymbolicLink()).toBe(true);
  });

  it("M4: empties the isolated HOME and removes what a test left next to the working copy", () => {
    const repo = repoFixture();
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    seedSandbox(nodeTreeFs, sandbox, { repo, files: FILES, mutated: [] }, random);
    writeFileSync(join(sandbox.home, ".npmrc"), "state");
    writeFileSync(join(sandbox.root, "left-by-a-test.json"), "{}");
    mkdirSync(join(sandbox.root, "state-dir"));
    resetSandbox(nodeTreeFs, repo, sandbox);
    expect(existsSync(join(sandbox.home, ".npmrc"))).toBe(false);
    expect(existsSync(sandbox.home)).toBe(true);
    expect(existsSync(join(sandbox.root, "left-by-a-test.json"))).toBe(false);
    expect(existsSync(join(sandbox.root, "state-dir"))).toBe(false);
    expect(existsSync(join(sandbox.root, ".owner.json"))).toBe(true);
    expect(existsSync(sandbox.dir)).toBe(true);
    // The reset's `?? []` guard: a root listing that comes back empty-handed leaves it as it is.
    const blind: TreeFs = {
      ...nodeTreeFs,
      readdir: (path) =>
        path === sandbox.root ? (null as unknown as string[]) : nodeTreeFs.readdir(path),
    };
    writeFileSync(join(sandbox.root, "kept.json"), "{}");
    resetSandbox(blind, repo, sandbox);
    expect(existsSync(join(sandbox.root, "kept.json"))).toBe(true);
  });

  it("a materialised deletion and a git init are part of the seeded state", () => {
    const repo = repoFixture();
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    seedSandbox(
      nodeTreeFs,
      sandbox,
      {
        repo,
        files: FILES,
        mutated: [],
        materialize: (dir) => {
          rmSync(join(dir, "lib2", "x.ts"));
          return { written: [], deleted: ["lib2/x.ts"] };
        },
        gitInit: (dir) => mkdirSync(join(dir, ".git")),
      },
      random,
    );
    expect(sandbox.pristine.has("lib2/x.ts")).toBe(false);
    expect(sandbox.unmanaged.has(".git")).toBe(true);
    writeFileSync(join(sandbox.dir, "lib2", "x.ts"), "back");
    resetSandbox(nodeTreeFs, repo, sandbox);
    expect(existsSync(join(sandbox.dir, "lib2", "x.ts"))).toBe(false);
    expect(existsSync(join(sandbox.dir, ".git"))).toBe(true);
  });

  it("detects a same-size rewrite through a replaced inode", () => {
    const repo = repoFixture();
    const space = createRunSpace(
      { fs: nodeTreeFs, tmp: TMP, owner: owner(), random, onRoot: (r) => made.push(r) },
      1,
    );
    const sandbox = space.sandboxes[0];
    if (sandbox === undefined) {
      throw new Error("no sandbox");
    }
    seedSandbox(nodeTreeFs, sandbox, { repo, files: FILES, mutated: [] }, random);
    const file = join(sandbox.dir, "src", "a.ts");
    const temp = join(sandbox.dir, "src", "t");
    writeFileSync(temp, "export const b = 1;\n");
    rmSync(file);
    linkSync(temp, file);
    rmSync(temp);
    const report = resetSandbox(nodeTreeFs, repo, sandbox);
    expect(report.restored).toContain("src/a.ts");
    expect(readFileSync(file, "utf8")).toBe("export const a = 1;\n");
  });
});

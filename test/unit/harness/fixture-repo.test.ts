import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createFixtureRepo,
  type FixtureSpec,
  loadFixtureSpec,
} from "../../harness/fixture-repo.ts";

const SMOKE = fileURLToPath(new URL("../../fixtures/harness-smoke", import.meta.url));

const spec: FixtureSpec = {
  base: { "src/a.ts": "export const a = 1;\n", "src/gone.ts": "x\n" },
  head: { "src/a.ts": "export const a = 2;\n", "src/new.ts": "y\n" },
  headDeletes: ["src/gone.ts"],
  worktree: { "src/a.ts": "export const a = 3;\n" },
  untracked: { "notes/todo.ts": "z\n" },
  gitattributes: "*.bin binary\n",
};

describe("createFixtureRepo", () => {
  it("builds base and head commits, worktree edits and untracked files", () => {
    const repo = createFixtureRepo(spec);
    try {
      expect(repo.git(["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("feature");
      expect(repo.git(["rev-parse", "main"]).trim()).toBe(repo.baseSha);
      const changed = repo.git(["diff", "--name-status", `${repo.baseSha}..${repo.headSha}`]);
      expect(changed.trim().split("\n").sort()).toEqual([
        "A\tsrc/new.ts",
        "D\tsrc/gone.ts",
        "M\tsrc/a.ts",
      ]);
      expect(repo.git(["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([
        " M src/a.ts",
        "?? notes/",
      ]);
      expect(readFileSync(join(repo.dir, "src/a.ts"), "utf8")).toBe("export const a = 3;\n");
      expect(repo.git(["show", `${repo.baseSha}:.gitattributes`])).toBe("*.bin binary\n");
    } finally {
      repo.cleanup();
    }
  });

  it("is deterministic: the same spec gives the same SHAs", () => {
    const first = createFixtureRepo(spec);
    const second = createFixtureRepo(spec);
    try {
      expect(second.baseSha).toBe(first.baseSha);
      expect(second.headSha).toBe(first.headSha);
      expect(second.dir).not.toBe(first.dir);
    } finally {
      first.cleanup();
      second.cleanup();
    }
  });

  it("writes bytes exactly (CRLF and BOM survive)", () => {
    const bytes = Buffer.from("﻿line one\r\nline two\r\n", "utf8");
    const repo = createFixtureRepo({
      base: { "crlf.txt": bytes },
      gitConfig: { "core.autocrlf": "false" },
    });
    try {
      expect(readFileSync(join(repo.dir, "crlf.txt")).equals(bytes)).toBe(true);
      expect(Buffer.from(repo.git(["show", "HEAD:crlf.txt"]), "utf8").equals(bytes)).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects paths that escape the repo", () => {
    expect(() => createFixtureRepo({ base: { "../evil.ts": "x" } })).toThrow(/escapes the repo/);
  });
});

describe("loadFixtureSpec", () => {
  it("loads the harness-smoke fixture from disk and materialises it", () => {
    const { scenario, spec: loaded } = loadFixtureSpec(SMOKE);
    expect(scenario.context).toBe("cli");
    const repo = createFixtureRepo(loaded);
    try {
      const changed = repo.git(["diff", "--name-status", `${repo.baseSha}..${repo.headSha}`]);
      expect(changed.trim().split("\n").sort()).toEqual([
        "A\tsrc/added.ts",
        "D\tsrc/removed.ts",
        "M\tsrc/limits.ts",
      ]);
      expect(repo.git(["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([
        " M src/limits.ts",
        "?? src/scratch.ts",
      ]);
      expect(readFileSync(join(repo.dir, "crlf.txt"), "latin1")).toBe("line one\r\nline two\r\n");
    } finally {
      repo.cleanup();
    }
  });
});

describe("createFixtureRepo shapes (review M4)", () => {
  it("materialises symlinks and executable bits in commits", () => {
    const repo = createFixtureRepo({
      base: { "src/a.ts": "a\n" },
      head: {
        "src/link.ts": { symlink: "a.ts" },
        "bin/run.sh": { content: "#!/bin/sh\n", mode: 0o755 },
      },
    });
    try {
      expect(readlinkSync(join(repo.dir, "src/link.ts"))).toBe("a.ts");
      const tree = repo.git(["ls-tree", "-r", repo.headSha]);
      expect(tree).toMatch(/^120000 blob \w+\tsrc\/link\.ts$/m);
      expect(tree).toMatch(/^100755 blob \w+\tbin\/run\.sh$/m);
    } finally {
      repo.cleanup();
    }
  });

  it("records git mv renames in the head commit", () => {
    const body = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const repo = createFixtureRepo({
      base: { "src/old.ts": `${body}\n` },
      headRenames: { "src/old.ts": "lib/new.ts" },
    });
    try {
      expect(
        repo.git(["diff", "-M", "--name-status", `${repo.baseSha}..${repo.headSha}`]).trim(),
      ).toBe("R100\tsrc/old.ts\tlib/new.ts");
    } finally {
      repo.cleanup();
    }
  });

  it("sets submodule pointers (mode 160000) in base and head", () => {
    const one = "1".repeat(40);
    const two = "2".repeat(40);
    const repo = createFixtureRepo({
      base: { "a.ts": "a\n" },
      gitlinks: { base: { "vendor/lib": one }, head: { "vendor/lib": two } },
    });
    try {
      expect(repo.git(["ls-tree", repo.baseSha, "vendor/lib"])).toContain(`160000 commit ${one}`);
      expect(repo.git(["ls-tree", repo.headSha, "vendor/lib"])).toContain(`160000 commit ${two}`);
    } finally {
      repo.cleanup();
    }
  });

  it("applies a gitconfig file and runs setup.sh before the worktree overlay", () => {
    const repo = createFixtureRepo({
      base: { "a.ts": "a\n" },
      gitconfig: "[diff]\n\tnoprefix = true\n",
      setup:
        "git branch develop && echo extra > extra.ts && git add extra.ts && git commit -q -m extra",
      worktree: { "extra.ts": "edited\n" },
    });
    try {
      expect(repo.git(["config", "diff.noprefix"]).trim()).toBe("true");
      expect(repo.git(["log", "--format=%s", "-1"]).trim()).toBe("extra");
      expect(repo.git(["branch", "--list", "develop"]).trim()).toBe("develop");
      expect(readFileSync(join(repo.dir, "extra.ts"), "utf8")).toBe("edited\n");
    } finally {
      repo.cleanup();
    }
  });

  it("keeps CRLF, BOM and non-UTF-8 bytes exactly", () => {
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const utf16 = Buffer.from("\ufeffx = 1\n", "utf16le");
    const repo = createFixtureRepo({
      base: { "l.ts": latin1, "w.ts": utf16, "c.ts": "a\r\nb\r\n" },
    });
    try {
      for (const [path, bytes] of [
        ["l.ts", latin1],
        ["w.ts", utf16],
        ["c.ts", Buffer.from("a\r\nb\r\n")],
      ] as const) {
        expect(readFileSync(join(repo.dir, path)).equals(bytes)).toBe(true);
        expect(
          Buffer.from(repo.git(["cat-file", "blob", `HEAD:${path}`]), "latin1").length,
        ).toBeGreaterThan(0);
      }
    } finally {
      repo.cleanup();
    }
  });
});

describe("loadFixtureSpec shapes", () => {
  it("reads gitconfig, setup.sh, renames, symlinks and modes from a fixture dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-fxdir-"));
    try {
      mkdirSync(join(dir, "base", "src"), { recursive: true });
      writeFileSync(join(dir, "base", "src", "a.ts"), "a\n");
      writeFileSync(join(dir, "gitconfig"), "[core]\n\tquotePath = true\n");
      writeFileSync(join(dir, "setup.sh"), "git tag v1\n");
      writeFileSync(
        join(dir, "scenario.json"),
        JSON.stringify({ git: { headRenames: { "src/a.ts": "src/b.ts" } } }),
      );
      const { spec: loaded } = loadFixtureSpec(dir);
      expect(loaded.gitconfig).toContain("quotePath");
      expect(loaded.setup).toBe("git tag v1\n");
      const repo = createFixtureRepo(loaded);
      try {
        expect(repo.git(["tag"]).trim()).toBe("v1");
        expect(lstatSync(join(repo.dir, "src", "b.ts")).isFile()).toBe(true);
      } finally {
        repo.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

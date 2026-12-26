// collectDiff edge cases that a real repository rarely produces: a failing git, untracked files
// that are unsafe, executable or unreadable, a worktree path that is no longer a regular file, and
// a base gitlink that became a file. Git and the filesystem are fakes, so each case is exact.
import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../src/core/errors.ts";
import { silentLogger } from "../../../src/core/log.ts";
import type { FileStat, FsPort } from "../../../src/core/ports.ts";
import { type RangeInfo, WORKTREE } from "../../../src/core/types.ts";
import { buildDiffFiles, collectDiff } from "../../../src/git/diff.ts";
import type { Git, GitResult } from "../../../src/git/exec.ts";

const ROOT = "/repo";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const SHA = (c: string) => c.repeat(40);

const z = (...parts: string[]) => Buffer.from(parts.map((p) => `${p}\0`).join(""), "utf8");
const raw = (oldMode: string, newMode: string, status: string, path: string) => [
  `:${oldMode} ${newMode} ${"1".repeat(7)} ${"2".repeat(7)} ${status}`,
  path,
];
const section = (path: string) =>
  `diff --git a/${path} b/${path}\nindex 1..2\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+y\n`;

interface Outputs {
  readonly raw?: Buffer;
  readonly numstat?: Buffer;
  readonly patch?: string;
  readonly others?: string[];
  /** ls-tree records per commit, as `mode type sha\tpath`. */
  readonly trees?: Readonly<Record<string, readonly string[]>>;
  readonly blobs?: Readonly<Record<string, string>>;
  /** Makes `git diff --raw` exit 128 with this stderr. */
  readonly failRaw?: string;
}

function fakeGit(out: Outputs): Git {
  const ok = (stdout: Buffer): GitResult => ({ status: 0, stdout, stderr: "" });
  const run = (args: readonly string[], options?: { readonly input?: Buffer | string }) => {
    if (args.includes("--raw")) {
      return out.failRaw === undefined
        ? ok(out.raw ?? Buffer.alloc(0))
        : { status: 128, stdout: Buffer.alloc(0), stderr: out.failRaw };
    }
    if (args.includes("--numstat")) {
      return ok(out.numstat ?? Buffer.alloc(0));
    }
    if (args[0] === "diff") {
      return ok(Buffer.from(out.patch ?? "", "latin1"));
    }
    if (args[0] === "ls-files") {
      return ok(z(...(out.others ?? [])));
    }
    if (args.includes("ls-tree")) {
      const commit = args[args.indexOf("--end-of-options") + 1] ?? "";
      const wanted = new Set(args.slice(args.indexOf("--") + 1));
      const records = (out.trees?.[commit] ?? []).filter((r) => wanted.has(r.split("\t")[1] ?? ""));
      return ok(z(...records));
    }
    if (args[0] === "cat-file") {
      const shas = String(options?.input ?? "")
        .split("\n")
        .filter((s) => s.length > 0);
      const parts = shas.map((sha) => {
        const body = out.blobs?.[sha] ?? "";
        return `${sha} blob ${Buffer.byteLength(body)}\n${body}\n`;
      });
      return ok(Buffer.from(parts.join("")));
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return {
    cwd: ROOT,
    run,
    ok(args, onError) {
      const result = run(args);
      if (result.status !== 0) {
        throw onError(result.stderr);
      }
      return result.stdout;
    },
  };
}

interface FakeFile {
  readonly stat: FileStat;
  readonly bytes?: string;
  /** What realpath returns; omitted means the path itself. */
  readonly real?: string | null;
}

function fakeFs(files: Readonly<Record<string, FakeFile>>, rootReal: string | null): FsPort {
  const at = (path: string) => files[path.slice(ROOT.length + 1)];
  const unused = () => {
    throw new Error("collectDiff must not write");
  };
  return {
    readFile: (path) => {
      const bytes = at(path)?.bytes;
      return bytes === undefined ? null : Buffer.from(bytes);
    },
    lstat: (path) => at(path)?.stat ?? null,
    realpath: (path) => {
      const entry = at(path);
      if (path === ROOT || entry === undefined) {
        return path === ROOT ? rootReal : null;
      }
      return entry.real === undefined ? path : entry.real;
    },
    writeFile: unused,
    remove: unused,
    mkdirp: unused,
    rename: unused,
  };
}

const file = (bytes: string, mode = 0o644): FakeFile => ({
  stat: { kind: "file", size: bytes.length, mode },
  bytes,
});

function collect(
  out: Outputs,
  files: Readonly<Record<string, FakeFile>> = {},
  head = WORKTREE,
  rootReal: string | null = ROOT,
) {
  const range: RangeInfo = { input: null, kind: "worktree", base: BASE, head, defaultBranch: null };
  return collectDiff({
    git: fakeGit(out),
    fs: fakeFs(files, rootReal),
    root: ROOT,
    range,
    logger: silentLogger(),
  });
}

function error(run: () => unknown): WouldfailError {
  try {
    run();
  } catch (caught) {
    expect(caught).toBeInstanceOf(WouldfailError);
    return caught as WouldfailError;
  }
  return expect.unreachable();
}

describe("collectDiff when git fails", () => {
  it("names the first stderr line", () => {
    const e = error(() => collect({ failRaw: "fatal: bad object\nmore detail\n" }));
    expect(e.code).toBe("WF-E401");
    expect(e.message).toBe("internal error: git diff --raw failed (fatal: bad object)");
  });

  it("says no output when stderr is empty", () => {
    const e = error(() => collect({ failRaw: "  \n" }));
    expect(e.message).toBe("internal error: git diff --raw failed (no output)");
  });
});

describe("buildDiffFiles with a patch section that names no path", () => {
  it("refuses instead of guessing which file it belongs to", () => {
    // Both header names have spaces and differ, and a mode-only section has no ---/+++ lines.
    const patch = "diff --git a/x y b/z w\nold mode 100644\nnew mode 100755\n";
    const e = error(() =>
      buildDiffFiles(z(...raw("100644", "100755", "M", "x y")), z("0\t0\tx y"), Buffer.from(patch)),
    );
    expect(e.code).toBe("WF-E401");
    expect(e.message).toMatch(/a patch section matches no changed path/);
  });
});

describe("untracked files", () => {
  it("an unsafe path is kept as invalid, with no lines and nothing read", () => {
    const [entry] = collect({ others: ["a/../b.ts"] });
    expect(entry).toEqual({
      path: "a/../b.ts",
      oldPath: null,
      status: "added",
      untracked: true,
      invalidPath: true,
      mode: null,
      binary: false,
      changedLines: [],
    });
  });

  it("an executable file gets mode 100755 and a plain one 100644", () => {
    const files = collect(
      { others: ["run.sh", "lib.ts"] },
      { "run.sh": file("#!/bin/sh\necho\n", 0o755), "lib.ts": file("a\nb\n") },
    );
    expect(files.map((f) => [f.path, f.mode, f.changedLines])).toEqual([
      ["lib.ts", "100644", [1, 2]],
      ["run.sh", "100755", [1, 2]],
    ]);
  });

  it("a symlink and a nested repository are listed without reading them", () => {
    const link: FakeFile = { stat: { kind: "symlink", size: 1, mode: 0o777 } };
    const files = collect({ others: ["link", "nested/"] }, { link });
    expect(files.map((f) => [f.path, f.mode, f.invalidPath])).toEqual([
      ["link", "120000", false],
      ["nested", "160000", false],
    ]);
  });

  it("a root that no longer resolves is compared as given", () => {
    const [entry] = collect({ others: ["a.ts"] }, { "a.ts": file("x\n") }, WORKTREE, null);
    expect(entry).toMatchObject({ path: "a.ts", invalidPath: false, changedLines: [1] });
  });

  it("an executable binary file is binary with mode 100755", () => {
    const [entry] = collect({ others: ["tool"] }, { tool: file("\0ELF", 0o755) });
    expect(entry).toMatchObject({ mode: "100755", binary: true, changedLines: [] });
  });

  it.each([
    ["vanished before it was read", {}],
    ["is a fifo", { p: { stat: { kind: "other", size: 0, mode: 0o644 } } }],
    ["resolves outside the repository", { p: { ...file("x\n"), real: "/elsewhere/p" } }],
    ["does not resolve", { p: { ...file("x\n"), real: null } }],
    ["cannot be read", { p: { stat: { kind: "file", size: 1, mode: 0o644 } } }],
  ] as const)("a path that %s is marked invalid instead of measured", (_, files) => {
    const [entry] = collect({ others: ["p"] }, files as Record<string, FakeFile>);
    expect(entry).toMatchObject({ path: "p", invalidPath: true, mode: null, changedLines: [] });
  });
});

describe("binary detection from the bytes of each side", () => {
  it("a tracked worktree path that is no longer a regular file is judged by its base side", () => {
    const out: Outputs = {
      raw: z(...raw("100644", "100644", "M", "a.ts")),
      numstat: z("1\t1\ta.ts"),
      patch: section("a.ts"),
      trees: { [BASE]: [`100644 blob ${SHA("c")}\ta.ts`] },
      blobs: { [SHA("c")]: "x\n" },
    };
    const dir: FakeFile = { stat: { kind: "dir", size: 0, mode: 0o755 } };
    expect(collect(out, { "a.ts": dir })).toMatchObject([{ binary: false, changedLines: [1] }]);
    const binaryBase = { ...out, blobs: { [SHA("c")]: "\0x\n" } };
    expect(collect(binaryBase, { "a.ts": dir })).toMatchObject([
      { binary: true, changedLines: [] },
    ]);
    // A regular worktree file is read, and an untracked listing of a tracked path is not doubled.
    const tracked = { ...out, others: ["a.ts"] };
    expect(collect(tracked, { "a.ts": file("\0y\n") })).toMatchObject([
      { path: "a.ts", untracked: false, binary: true },
    ]);
  });

  it("a deleted file is never read on either side", () => {
    const out: Outputs = {
      raw: z(...raw("100644", "000000", "D", "gone.ts")),
      numstat: z("0\t1\tgone.ts"),
      patch: "diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
    };
    expect(collect(out)).toMatchObject([{ path: "gone.ts", status: "deleted", binary: false }]);
  });

  it("a base gitlink that became a file is judged by its new bytes only", () => {
    const out: Outputs = {
      raw: z(...raw("160000", "100644", "T", "sub")),
      numstat: z("1\t1\tsub"),
      patch: section("sub"),
      trees: {
        [BASE]: [`160000 commit ${SHA("d")}\tsub`],
        [HEAD]: [`100644 blob ${SHA("e")}\tsub`],
      },
      blobs: { [SHA("e")]: "y\n" },
    };
    expect(collect(out, {}, HEAD)).toMatchObject([
      { path: "sub", status: "type-changed", binary: false, changedLines: [1] },
    ]);
  });
});

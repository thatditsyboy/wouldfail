// P4-D16, PE-16 and the size extension: before every run every mutable file is replaced through
// temp-and-rename with one shared, strictly newer mtime and a CSPRNG-length comment padding, so
// no file metadata (mtime, ctime, birthtime, inode, size) tells a mutant or canary run apart.

import type { Stats } from "node:fs";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import {
  commentPrefix,
  MAX_PADDING,
  padded,
  paddingLengths,
  SandboxWriter,
  UnsafeSandboxPath,
} from "../../../src/sandbox/write.ts";

const TMP = realpathSync(tmpdir());
let counter = 0;
const random = () => `r${process.pid}y${counter++}`;
let made: string[] = [];
afterEach(() => {
  for (const path of made) {
    rmSync(path, { recursive: true, force: true });
  }
  made = [];
});

function sandboxDir(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(TMP, "fm-")));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const PAD_LINE = /^(\/\/|#)-*$/;

/** Every rule of the padding format, checked on one padded result. */
function checkFormat(original: Buffer, result: Buffer, rel: string, length: number): void {
  expect(result.length).toBe(original.length + length);
  if (length === 0) {
    expect(result.equals(original)).toBe(true);
    return;
  }
  const text = result.toString("latin1");
  const crlf = /\r\n/.test(original.toString("latin1"));
  const eol = crlf ? "\r\n" : "\n";
  expect(text.endsWith(eol)).toBe(true);
  expect(text.endsWith(`${eol}${eol}`)).toBe(false);
  expect(text).not.toMatch(/\*\/|\/\*!|\u2028|\u2029/);
  const origLines = original.toString("latin1").split(eol);
  const lines = text.split(eol);
  // Lines never move: every original line keeps its number, unless it is a final
  // sourceMappingURL line, which the padding goes before.
  const sourceUrl = /^\/\/[#@] source(?:Mapping)?URL=/;
  const lastOrig = origLines.at(-1) === "" ? origLines.length - 2 : origLines.length - 1;
  const keepsLast = !sourceUrl.test(origLines[lastOrig] ?? "");
  const kept = keepsLast ? lastOrig + 1 : lastOrig;
  expect(lines.slice(0, kept)).toEqual(origLines.slice(0, kept));
  const added = lines.slice(kept, keepsLast ? -1 : -2);
  for (const line of added) {
    expect(line).toMatch(PAD_LINE);
    expect(line.length).toBeLessThanOrEqual(79);
    expect(line.startsWith(commentPrefix(rel) as string)).toBe(true);
  }
  if (!keepsLast) {
    expect(lines.at(-2)).toBe(origLines[lastOrig]);
  }
}

describe("padding format (P4-D16 extended)", () => {
  const cases: [string, string][] = [
    ["src/a.ts", "export const a = 1;\n"],
    ["src/a.ts", "export const a = 1;"],
    ["src/a.ts", "export const a = 1;\r\nexport const b = 2;\r\n"],
    ["src/a.ts", "export const a = 1;\r\nexport const b = 2;"],
    ["src/a.js", "const a = 1;\n//# sourceMappingURL=a.js.map\n"],
    ["src/a.js", "const a = 1;\n//# sourceMappingURL=a.js.map"],
    ["src/a.js", "const a = 1;\n//# sourceURL=a.js\n"],
    ["src/a.ts", "export const a = 1;\n\n\n"],
    ["src/a.ts", "// a trailing comment without newline"],
    ["src/a.ts", ""],
    ["pkg/mod.py", "def f(x):\n    if x:\n        return 1\n"],
    ["pkg/mod.py", "def f(x):\n    if x:\n        return 1"],
    ["pkg/mod.py", "def f(x):\r\n    return 1\r\n"],
  ];

  it.each(cases)("%s %j takes every allowed length, in the format", (rel, text) => {
    const original = Buffer.from(text, "latin1");
    const lengths = paddingLengths(original, rel);
    const seen = new Set<number>();
    for (let i = 0; i < lengths.count; i++) {
      const length = lengths.at(i);
      seen.add(length);
      checkFormat(original, padded(original, rel, length), rel, length);
    }
    expect(seen.size).toBe(lengths.count);
    expect(Math.max(...seen)).toBe(MAX_PADDING);
    expect(seen.has(0)).toBe(true);
    // The only lengths left out are the few below one comment line.
    const missing = [...Array(MAX_PADDING + 1).keys()].filter((n) => !seen.has(n));
    expect(missing.length).toBeLessThanOrEqual(4);
    expect(missing.every((n) => n < 6)).toBe(true);
  });

  it("is plain fill, never a directive, and leaves other kinds of file alone", () => {
    const original = Buffer.from("x = 1\n");
    const text = padded(original, "m.py", 300).toString("utf8").slice(original.length);
    expect(text).toMatch(/^(#-*\n)+$/);
    expect(text).not.toMatch(/eslint|@ts-|noqa|type:|pragma|istanbul|c8|coding/);
    expect(commentPrefix("data.json")).toBeNull();
    expect(paddingLengths(Buffer.from("{}"), "data.json").count).toBe(1);
    expect(padded(Buffer.from("{}"), "data.json", 0).toString()).toBe("{}");
    expect(() => padded(original, "m.py", 1)).toThrow(/not a length/);
  });

  it("padded Python still compiles with the same line numbers (indented block at the end)", () => {
    // Checked by reading: a comment line at column 0 after an indented block is not a dedent
    // token, so the block still ends at EOF. The integration matrix runs it under pytest.
    const original = Buffer.from("def f(x):\n    if x:\n        return 1");
    const result = padded(original, "m.py", 200).toString("utf8");
    expect(result.split("\n").slice(0, 3)).toEqual(original.toString().split("\n"));
  });
});

function writer(dir: string, mutable: string[], extra: Partial<{ nowMs: () => number }> = {}) {
  return new SandboxWriter({
    fs: nodeTreeFs,
    dir,
    mutable,
    maxOriginalMtimeSec: 0,
    manifest: new Map(),
    random,
    ...extra,
  });
}

describe("every mutable file looks new before every run (PE-16)", () => {
  it("one shared mtime, new inode, ctime and birthtime on the changed and the unchanged file", () => {
    const dir = sandboxDir({
      "src/cap.ts": "export const c = 1;\n",
      "src/floor.ts": "export const f = 2;\n",
    });
    const w = writer(dir, ["src/cap.ts", "src/floor.ts"]);
    const st = (f: string): Stats => statSync(join(dir, f));
    const before = [st("src/cap.ts"), st("src/floor.ts")];
    w.write("src/cap.ts", Buffer.from("export const c = 2;\n"));
    w.refresh();
    const after = [st("src/cap.ts"), st("src/floor.ts")];
    const [cap, floor] = after as [Stats, Stats];
    expect(cap.mtimeMs).toBe(floor.mtimeMs);
    for (const [i, s] of after.entries()) {
      const old = before[i] as Stats;
      expect(s.ino).not.toBe(old.ino);
      expect(s.mtimeMs).toBeGreaterThan(old.mtimeMs);
      expect(s.birthtimeMs).toBeGreaterThanOrEqual(old.birthtimeMs);
      expect(s.ctimeMs).toBeGreaterThanOrEqual(old.ctimeMs);
    }
    // ctime and birthtime are set by the kernel at the write; the two files' differ by no more
    // than the batch takes, whichever file was the mutated one.
    expect(Math.abs(cap.ctimeMs - floor.ctimeMs)).toBeLessThan(1000);
    expect(Math.abs(cap.birthtimeMs - floor.birthtimeMs)).toBeLessThan(1000);
    expect(readFileSync(join(dir, "src/cap.ts"), "utf8")).toMatch(/^export const c = 2;\n/);
    // The next run gets the originals again, padded afresh; the writer keeps them unpadded.
    w.refresh();
    expect(readFileSync(join(dir, "src/cap.ts"), "utf8")).toMatch(/^export const c = 1;\n/);
    expect(w.original("src/cap.ts")?.toString()).toBe("export const c = 1;\n");
  });

  it("the order is fresh per batch and the mtime strictly newer", () => {
    const files = Array.from({ length: 8 }, (_, i) => `src/f${i}.ts`);
    const dir = sandboxDir(Object.fromEntries(files.map((f) => [f, "x;\n"])));
    const order: string[][] = [];
    const log: string[] = [];
    const fs = {
      ...nodeTreeFs,
      rename: (a: string, b: string) => {
        log.push(b.slice(dir.length + 1));
        nodeTreeFs.rename(a, b);
      },
    };
    const w = new SandboxWriter({
      fs,
      dir,
      mutable: files,
      maxOriginalMtimeSec: 0,
      manifest: new Map(),
      random,
      nowMs: () => 5_000_000,
    });
    const mtimes: number[] = [];
    for (let n = 0; n < 6; n++) {
      log.length = 0;
      w.refresh();
      order.push([...log]);
      mtimes.push(statSync(join(dir, "src/f0.ts")).mtimeMs / 1000);
    }
    expect(new Set(order.map((o) => o.join())).size).toBeGreaterThan(1);
    expect(mtimes).toEqual(mtimes.map((_, i) => 5000 + i));
  });

  it("sizes vary per run, so a fixed-length edit cannot be told from the size", () => {
    const dir = sandboxDir({ "src/a.ts": "export const a = 1;\n" });
    const w = writer(dir, ["src/a.ts"]);
    const sizes = new Set<number>();
    for (let n = 0; n < 40; n++) {
      w.refresh();
      sizes.add(statSync(join(dir, "src/a.ts")).size);
    }
    expect(sizes.size).toBeGreaterThan(30);
  });

  it("a test that swaps a sandbox file for a hardlink to a real file leaves the real file unchanged", () => {
    const outside = sandboxDir({ "real.ts": "do not touch\n" });
    const dir = sandboxDir({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
    });
    const w = writer(dir, ["src/a.ts", "src/b.ts"]);
    w.write("src/a.ts", Buffer.from("export const a = 2;\n"));
    w.refresh();
    // The test, during its run: both files become hardlinks to the real file.
    for (const f of ["src/a.ts", "src/b.ts"]) {
      rmSync(join(dir, f));
      linkSync(join(outside, "real.ts"), join(dir, f));
    }
    // The next run's batch: temp-and-rename replaces the links, never writes through them.
    w.refresh();
    expect(readFileSync(join(outside, "real.ts"), "utf8")).toBe("do not touch\n");
    expect(statSync(join(outside, "real.ts")).nlink).toBe(1);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toMatch(/^export const a = 1;\n/);
  });

  it("refuses a write to a file outside the mutable set, and a symlinked mutable file", () => {
    const dir = sandboxDir({ "src/a.ts": "a;\n", "src/other.ts": "o;\n" });
    const w = writer(dir, ["src/a.ts"]);
    expect(() => w.write("src/other.ts", Buffer.from("x"))).toThrow(UnsafeSandboxPath);
    const outside = sandboxDir({ "v.ts": "keep\n" });
    rmSync(join(dir, "src/a.ts"));
    symlinkSync(join(outside, "v.ts"), join(dir, "src/a.ts"));
    const linked = writer(dir, ["src/a.ts"]);
    expect(() => linked.refresh()).toThrow(UnsafeSandboxPath);
    expect(readFileSync(join(outside, "v.ts"), "utf8")).toBe("keep\n");
  });
});

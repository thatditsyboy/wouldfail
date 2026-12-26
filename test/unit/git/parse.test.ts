// DIF parser cases at unit level (06a): hunk headers, "\ No newline", quoted paths, invalid
// paths, mismatch detection and fuzzing. TC-SEC-030 / TC-DIF-018 drive crafted git output
// through the parser and the classifier with an FsPort-style spy (R31: no --diff-file flag).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { WouldfailError } from "../../../src/core/errors.ts";
import { pathProblem } from "../../../src/core/paths.ts";
import { buildDiffFiles, countLines, looksBinary } from "../../../src/git/diff.ts";
import {
  decodeHeaderPath,
  decodeToken,
  parseGitHeader,
  parseNumstatZ,
  parsePatch,
  parseRawZ,
} from "../../../src/git/parse.ts";
import { type ContentSource, classify } from "../../../src/scope/classify.ts";

const z = (...parts: string[]) => Buffer.from(`${parts.join("\0")}\0`, "utf8");
const raw = (status: string, ...paths: string[]) => [
  `:100644 100644 ${"a".repeat(7)} ${"b".repeat(7)} ${status}`,
  ...paths,
];
const patch = (text: string) => Buffer.from(text, "latin1");

function section(path: string, hunks: string): string {
  return `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n${hunks}`;
}

describe("hunks", () => {
  it("TC-DIF-004 hunk header variants", () => {
    expect(parsePatch(patch(section("a.ts", "@@ -5 +5 @@\n-x\n+y\n")))[0]?.added).toEqual([5]);
    expect(parsePatch(patch(section("a.ts", "@@ -5,0 +6,3 @@\n+a\n+b\n+c\n")))[0]?.added).toEqual([
      6, 7, 8,
    ]);
    expect(parsePatch(patch(section("a.ts", "@@ -5,3 +4,0 @@\n-a\n-b\n-c\n")))[0]?.added).toEqual(
      [],
    );
  });

  it("TC-DIF-005 '\\ No newline at end of file' is ignored and the last line still counts", () => {
    const text = section(
      "a.ts",
      "@@ -3 +3 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
    );
    expect(parsePatch(patch(text))[0]?.added).toEqual([3]);
  });

  it("N-W40-1 a BOM-only change on line 1 is not a changed line; a real edit there is", () => {
    const bom = "\u00ef\u00bb\u00bf";
    expect(parsePatch(patch(section("a.ts", `@@ -1 +1 @@\n-one\n+${bom}one\n`)))[0]?.added).toEqual(
      [],
    );
    expect(
      parsePatch(patch(section("a.ts", `@@ -1 +1 @@\n-${bom}one\r\n+one\n`)))[0]?.added,
    ).toEqual([]);
    expect(parsePatch(patch(section("a.ts", `@@ -1 +1 @@\n-one\n+${bom}two\n`)))[0]?.added).toEqual(
      [1],
    );
  });

  it("a content line that looks like a header inside a hunk is content", () => {
    const text = section("a.ts", "@@ -1,0 +1,2 @@\n+++ b/evil.ts\n+rename to evil\n");
    const parsed = parsePatch(patch(text));
    expect(parsed).toEqual([{ path: "a.ts", oldPath: "a.ts", added: [1, 2] }]);
  });
});

describe("paths", () => {
  it("TC-DIF-009 decodes octal-quoted, escaped and tab-suffixed header paths", () => {
    expect(decodeHeaderPath('"b/\\303\\251.ts"', "b/")).toBe("é.ts");
    expect(decodeHeaderPath('"b/t\\tab.ts"', "b/")).toBe("t\tab.ts");
    expect(decodeHeaderPath('"b/q\\"uote.ts"', "b/")).toBe('q"uote.ts');
    expect(decodeHeaderPath('"b/back\\\\slash.ts"', "b/")).toBe("back\\slash.ts");
    expect(decodeHeaderPath('"b/new\\nline.ts"', "b/")).toBe("new\nline.ts");
    expect(decodeHeaderPath("b/a b.ts\t", "b/")).toBe("a b.ts");
    expect(decodeHeaderPath("/dev/null", "b/")).toBeNull();
  });

  it("TC-DIF-009 numstat and patch paths agree for exotic names", () => {
    const names = ["é.ts", "a b.ts", "t\tab.ts", 'q"uote.ts', "back\\slash.ts", "new\nline.ts"];
    const quote = (n: string) =>
      /[\t\n"\\]/.test(n)
        ? `"b/${n.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/"/g, '\\"')}"`
        : `b/${n}${n.includes(" ") ? "\t" : ""}`;
    const patchText = names
      .map(
        (n) =>
          `diff --git x y\nnew file mode 100644\n--- /dev/null\n+++ ${quote(n)}\n@@ -0,0 +1 @@\n+x\n`,
      )
      .join("");
    const files = buildDiffFiles(
      z(...names.flatMap((n) => [`:000000 100644 0000000 1234567 A`, n])),
      z(...names.map((n) => `1\t0\t${n}`)),
      Buffer.from(Buffer.from(patchText, "utf8").toString("latin1"), "latin1"),
    );
    expect(files.map((f) => f.path)).toEqual(names);
    expect(files.every((f) => f.changedLines.length === 1)).toBe(true);
  });

  it("TC-DIF-007 numstat renames carry the old path", () => {
    expect(parseNumstatZ(z("0\t0\t", "old.ts", "new.ts"))).toEqual([
      { path: "new.ts", oldPath: "old.ts", binary: false },
    ]);
    expect(parseRawZ(z(...raw("R100", "old.ts", "new.ts")))[0]).toMatchObject({
      status: "R",
      path: "new.ts",
      oldPath: "old.ts",
    });
  });

  it("TC-DIF-006 '-\\t-' numstat means binary", () => {
    expect(parseNumstatZ(z("-\t-\tlogo.png"))).toEqual([
      { path: "logo.png", oldPath: null, binary: true },
    ]);
    expect(looksBinary(Buffer.from([1, 0, 2]))).toBe(true);
    expect(countLines(Buffer.from("a\nb"))).toBe(2);
    expect(countLines(Buffer.from(""))).toBe(0);
  });
});

const NOT_A_REPO_PATHS = [
  "../../.ssh/x",
  "/etc/passwd",
  "C:\\x",
  "a/.git/config",
  "a\0b",
  "..\\..\\x",
  ".GIT/hooks/pre-commit",
];

describe("invalid paths (SEC-20)", () => {
  it.each(NOT_A_REPO_PATHS)(
    "TC-DIF-018 / TC-SEC-030 %j is skipped as invalid-path and never read",
    (bad) => {
      const hunk = "@@ -1 +1 @@\n-a\n+b\n";
      const files = bad.includes("\0")
        ? [
            ...buildDiffFiles(
              z(...raw("M", "src/ok.ts")),
              z("1\t1\tsrc/ok.ts"),
              patch(section("src/ok.ts", hunk)),
            ),
            {
              path: bad,
              oldPath: null,
              status: "modified" as const,
              mode: "100644",
              binary: false,
              changedLines: [1],
              untracked: false,
              invalidPath: pathProblem(bad) !== null,
            },
          ]
        : buildDiffFiles(
            z(...raw("M", bad), ...raw("M", "src/ok.ts")),
            z(`1\t1\t${bad}`, "1\t1\tsrc/ok.ts"),
            patch(`${section(bad, hunk)}${section("src/ok.ts", hunk)}`),
          );
      const reads: string[] = [];
      const content: ContentSource = {
        read: (paths) => {
          reads.push(...paths);
          return new Map(paths.map((p) => [p, Buffer.from("x\n")]));
        },
        attributes: () => ({ base: new Map(), head: new Map() }),
        readBase: () => new Map(),
        baseSourceDirs: () => new Set(),
      };
      const result = classify(files, { testPatterns: null, include: ["**"], exclude: [] }, content);
      expect(result.skipped).toContainEqual({ path: bad, reason: "invalid-path" });
      expect(result.files.map((f) => f.path)).toEqual(["src/ok.ts"]);
      expect(reads).not.toContain(bad);
      expect(reads.every((p) => pathProblem(p) === null)).toBe(true);
    },
  );

  it("pathProblem accepts ordinary and exotic-but-safe names", () => {
    for (const ok of [
      "src/a.ts",
      "é.ts",
      "a b/c\td.ts",
      "new\nline.ts",
      "back\\slash.ts",
      ".github/workflows/ci.yml",
      ".gitignore",
    ]) {
      expect(pathProblem(ok)).toBeNull();
    }
  });
});

describe("mismatch and garbage", () => {
  it("TC-DIF-021 a numstat/patch path mismatch is loud (WF-E401), never a silent mis-scope", () => {
    const run = () =>
      buildDiffFiles(
        z(...raw("M", "a.ts")),
        z("1\t1\ta.ts"),
        patch(section("b.ts", "@@ -1 +1 @@\n-a\n+b\n")),
      );
    expect(run).toThrow(WouldfailError);
    expect(run).toThrow(/disagree/);
    expect(() => buildDiffFiles(z(...raw("M", "a.ts")), Buffer.alloc(0), patch(""))).toThrow(
      /3 raw|1 raw|entries/,
    );
  });

  it("TC-DIF-020 arbitrary bytes as git output: only WouldfailError, no unsafe path in scope", () => {
    const bytes = fc.uint8Array({ maxLength: 400 }).map((a) => Buffer.from(a));
    const chunks = fc
      .array(
        fc.constantFrom(
          ":100644 100644 aa bb M",
          "1\t1\t",
          "-\t-\t",
          "a.ts",
          "../x",
          "/etc/passwd",
          "\0",
          "\t",
          "R100",
        ),
        { maxLength: 30 },
      )
      .map((a) => Buffer.from(a.join(""), "latin1"));
    const patchy = fc
      .array(
        fc.constantFrom(
          "diff --git a/x b/x\n",
          "+++ b/../evil\n",
          "@@ -1 +1 @@\n",
          "+x\n",
          "-y\n",
          "@@ bad\n",
          '+++ "b/\\777"\n',
          "\\ No newline\n",
        ),
        { maxLength: 20 },
      )
      .map((a) => Buffer.from(a.join(""), "latin1"));
    fc.assert(
      fc.property(
        fc.oneof(bytes, chunks),
        fc.oneof(bytes, chunks),
        fc.oneof(bytes, patchy),
        (r, n, p) => {
          try {
            const files = buildDiffFiles(r, n, p);
            for (const file of files) {
              if (pathProblem(file.path) !== null) {
                expect(file.invalidPath).toBe(true);
              }
            }
          } catch (error: unknown) {
            expect(error).toBeInstanceOf(WouldfailError);
          }
        },
      ),
      { numRuns: 2000 },
    );
  });
});

/** git's quote_c_style with core.quotePath=false, returning raw bytes as latin1 characters. */
function gitQuote(name: string): string {
  const bytes = Buffer.from(name, "utf8");
  const named: Record<number, string> = {
    7: "a",
    8: "b",
    9: "t",
    10: "n",
    11: "v",
    12: "f",
    13: "r",
    34: '"',
    92: "\\",
  };
  let needs = false;
  let out = "";
  for (const byte of bytes) {
    if (byte < 0x20 || byte === 0x7f || byte === 34 || byte === 92) {
      needs = true;
      out += `\\${named[byte] ?? byte.toString(8).padStart(3, "0")}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return needs ? `"${out}"` : out;
}

describe("B1: type changes and quoted renames (phase 1 review)", () => {
  it("a file that becomes a symlink gives two sections, paired to one entry", () => {
    const text =
      "diff --git a/f.ts b/f.ts\ndeleted file mode 100644\nindex 1..0\n--- a/f.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n" +
      "diff --git a/f.ts b/f.ts\nnew file mode 120000\nindex 0..2\n--- /dev/null\n+++ b/f.ts\n@@ -0,0 +1 @@\n+m.sh\n\\ No newline at end of file\n";
    const files = buildDiffFiles(
      z(":100644 120000 1234567 7654321 T", "f.ts"),
      z("1\t1\tf.ts"),
      patch(text),
    );
    expect(files).toEqual([
      expect.objectContaining({
        path: "f.ts",
        status: "type-changed",
        mode: "120000",
        changedLines: [1],
      }),
    ]);
  });

  it("pure renames of quoted names decode `rename from` / `rename to`", () => {
    for (const [from, to] of [
      ['q"x.ts', 'r"y.ts'],
      ["b\\s.ts", "c\\t.ts"],
      ["t\tab.ts", "u\tab.ts"],
      ["a b.ts", "c d.ts"],
    ] as const) {
      const text = `diff --git ${gitQuote(`a/${from}`)} ${gitQuote(`b/${to}`)}\nsimilarity index 100%\nrename from ${gitQuote(from)}\nrename to ${gitQuote(to)}\n`;
      const files = buildDiffFiles(
        z(...raw("R100", from, to)),
        z("0\t0\t", from, to),
        patch(Buffer.from(text, "utf8").toString("latin1")),
      );
      expect(files).toEqual([
        expect.objectContaining({ path: to, oldPath: from, changedLines: [] }),
      ]);
    }
  });

  it("mode-only and binary sections take their path from the header", () => {
    expect(parseGitHeader("a/m.sh b/m.sh")).toEqual({ a: "m.sh", b: "m.sh" });
    expect(parseGitHeader("a/a b.ts b/a b.ts")).toEqual({ a: "a b.ts", b: "a b.ts" });
    expect(parseGitHeader('"a/q\\"x.ts" "b/r\\"y.ts"')).toEqual({ a: 'q"x.ts', b: 'r"y.ts' });
    expect(parseGitHeader("a/x b/y z")).toEqual({ a: null, b: null });
    const files = buildDiffFiles(
      z(":100644 100755 1 1 M", "m.sh"),
      z("0\t0\tm.sh"),
      patch("diff --git a/m.sh b/m.sh\nold mode 100644\nnew mode 100755\n"),
    );
    expect(files[0]?.changedLines).toEqual([]);
  });

  it("an empty line inside a hunk is context (diff.suppressBlankEmpty)", () => {
    const text = section("a.ts", "@@ -1,7 +1,7 @@\n-a\n+A\n b\n\n c\n d\n e\n-f\n+F\n");
    expect(parsePatch(patch(text))[0]?.added).toEqual([1, 7]);
  });

  it("property: any name git quotes decodes back to itself", () => {
    const char = fc.oneof(
      fc.constantFrom(
        "a",
        "Z",
        "0",
        ".",
        "-",
        " ",
        "\t",
        "\n",
        "\r",
        '"',
        "\\",
        "\u0001",
        "\u007f",
        "é",
        "日",
        " ",
      ),
    );
    fc.assert(
      fc.property(
        fc.array(char, { minLength: 1, maxLength: 12 }).map((cs) => cs.join("")),
        (name) => {
          // gitQuote returns raw bytes as latin1 characters, the form the parser reads.
          expect(decodeToken(gitQuote(`b/${name}`), "b/")).toBe(name);
          expect(decodeToken(gitQuote(name), null)).toBe(name);
          const header = `${gitQuote(`a/${name}`)} ${gitQuote(`b/${name}`)}`;
          const parsed = parseGitHeader(header);
          if (parsed.b !== null) {
            expect(parsed).toEqual({ a: name, b: name });
          }
        },
      ),
      { numRuns: 3000 },
    );
  });
});

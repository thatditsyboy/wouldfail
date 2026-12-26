// Unit level for scope/content.ts: P4-W5 in the content rules, OQ-24 finding positions and the
// R-WD7 judgement of a new file
// in a change that deletes base source. The repo-level routes are in
// test/integration/scope-delete-add.test.ts.
import { describe, expect, it } from "vitest";
import { type ContentContext, contentReason, decideContent } from "../../../src/scope/content.ts";
import { b, CASES } from "./pep263-cases.ts";

const ts = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n";
const long = `// ${"x".repeat(1300)}`;
const nul = Buffer.from(`${ts}// \u0000\n`);
const big = Buffer.from(`${ts}${"// filler filler filler filler\n".repeat(36_000)}`);
const plain: ContentContext = { underSourceRoot: true, replaces: null };
const BOM = String.fromCodePoint(0xfeff);

describe("OQ-24 positions of scope T08 findings", () => {
  it.each([
    ["@generated on line 1", `// @generated\n${ts}`, 1, "line"],
    ["DO NOT EDIT on line 5", `${ts}// DO NOT EDIT\n`, 5, "line"],
    ["a minified line", `${ts}${long}\n`, 5, "line"],
    ["a NUL byte", nul, 0, "file"],
    ["a 0xFF byte", Buffer.concat([Buffer.from(ts), Buffer.from([0xff, 0x0a])]), 0, "file"],
    ["over 1 MiB", big, 0, "file"],
  ] as const)("base source, %s", (_name, head, line, span) => {
    const decision = decideContent("src/a.ts", Buffer.from(ts), Buffer.from(head), plain);
    expect(decision.finding).toMatchObject({ severity: "error", line, span });
  });

  it.each([
    ["@generated", "// @generated\nexport const g = 1;\n", 1, "line"],
    ["a NUL byte", nul, 0, "file"],
    ["over 1 MiB", big, 0, "file"],
  ] as const)(
    "a new file under a source root, %s: a warn with the same position",
    (_n, head, line, span) => {
      const decision = decideContent("src/new.ts", undefined, Buffer.from(head), plain);
      expect(decision.finding).toMatchObject({ severity: "warn", line, span });
      expect(decision.unmeasurable).toBeNull();
    },
  );
});

describe("R-WD7 a new file in a change that deletes base source is judged as base source", () => {
  const gone: ContentContext = { underSourceRoot: true, replaces: "src/a.ts" };

  it.each([
    ["over 1 MiB", big, "too-large", "WF-E320"],
    ["a NUL byte", nul, "binary", "WF-E319"],
    ["UTF-16LE", Buffer.from(`${BOM}${ts}`, "utf16le"), "encoding", "WF-E319"],
  ] as const)(
    "%s: excluded by its head reason, T08 error, cannot-measure",
    (_n, head, reason, code) => {
      const decision = decideContent("src/moved.ts", undefined, head, gone);
      expect(decision.reason).toBe(reason);
      expect(decision.unmeasurable).toBe(code);
      expect(decision.finding).toMatchObject({
        rule: "T08",
        severity: "error",
        file: "src/moved.ts",
        path: "src/moved.ts",
        line: 0,
        span: "file",
      });
      expect(decision.finding?.message).toContain("deletes src/a.ts");
    },
  );

  it.each([
    ["@generated", `// @generated\n${ts}`, "generated", 1],
    ["minified", `${ts}${long}\n`, "minified", 5],
  ] as const)(
    "%s: stays in scope with a T08 error and no cannot-measure code",
    (_n, head, rule, line) => {
      const decision = decideContent("src/gen.ts", undefined, Buffer.from(head), gone);
      expect(decision.reason).toBeNull();
      expect(decision.unmeasurable).toBeNull();
      expect(decision.finding).toMatchObject({ severity: "error", line, span: "line" });
      expect(decision.finding?.message).toContain(rule);
    },
  );

  it("controls: outside a source root, or a plain head, nothing changes", () => {
    const outside = decideContent("assets/blob.ts", undefined, nul, {
      underSourceRoot: false,
      replaces: "src/a.ts",
    });
    expect(outside).toEqual({ reason: "binary", finding: null, unmeasurable: null });
    const clean = decideContent("src/clean.ts", undefined, Buffer.from(ts), gone);
    expect(clean).toEqual({ reason: null, finding: null, unmeasurable: null });
  });
});

describe("P4-W5 in the content rules", () => {
  it.each(CASES)("%s", (_name, bytes, readable) => {
    expect(contentReason(bytes, "py")).toBe(readable ? null : "encoding");
  });

  it("only Python files are decoded by a cookie; every other language must be UTF-8", () => {
    const latin = b('# coding: latin-1\nconst x = "', [0xe9], '";\n');
    expect(contentReason(latin, "py")).toBeNull();
    expect(contentReason(latin, "ts")).toBe("encoding");
    expect(contentReason(latin)).toBe("encoding");
  });

  it("a NUL byte is still binary, and size still wins, whatever the cookie", () => {
    expect(contentReason(b("# coding: latin-1\n", [0], "\n"), "py")).toBe("binary");
    const big = b("# coding: latin-1\n", "x = 1\n".repeat(200_000));
    expect(contentReason(big, "py")).toBe("too-large");
  });
});

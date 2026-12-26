// The Phase 6 escape channels: markdown code spans, fences and table cells (SEC-10, TC-SEC-008,
// TC-SEC-009), permalinks (SEC-11, TC-SEC-106), workflow commands (SEC-15, TC-SEC-105, TC-SEC-013),
// the agent channel (SEC-55) and SEC-13 in all six channels (TC-SEC-103), with fast-check
// properties checked against a GFM parser (Q17).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CAPS,
  CHANNELS,
  cap,
  escapeText,
  neutralizeCommands,
  sanitize,
} from "../../../src/render/escape.ts";
import { agentField, agentFunction, PathNamer } from "../../../src/render/escape-agent.ts";
import {
  codeSpan,
  fence,
  isSafeRepoPath,
  locationCell,
  permalink,
} from "../../../src/render/escape-markdown.ts";
import {
  encodeMessage,
  encodeProperty,
  framedLog,
  plainLogLine,
  workflowCommand,
} from "../../../src/render/escape-workflow.ts";
import { activeNodes, inlineCodes, noProblems, parseGfm, walk } from "../../harness/gfm.ts";

const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);
const cp = (code: number) => String.fromCodePoint(code);
// biome-ignore lint/suspicious/noControlCharactersInRegex: the property looks for controls.
const CONTROLS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/u;
const INVISIBLE = [0x202e, 0x200b, 0x200d, 0x2066, 0x061c, 0xfeff, 0x200e];
/** Strings that stress markdown, terminals and workflow commands. */
const hostile = fc.oneof(
  fc.string({ unit: "binary", maxLength: 300 }),
  fc
    .array(
      fc.constantFrom(
        "`",
        "``",
        "|",
        "\\",
        "\n",
        "\r",
        "<",
        ">",
        "<!--",
        "[x](https://evil.example)",
        "https://evil.example",
        "@everyone",
        "#1",
        "owner/repo#2",
        "%",
        ":",
        ",",
        "::",
        "\u001b]52;c;QUJD\u0007",
        "*",
        "_",
        "~~~",
        " ",
        cp(0x202e),
        cp(0xd800),
        "é",
        "a",
      ),
      { maxLength: 40 },
    )
    .map((parts) => parts.join("")),
);
const noUrl = () => false;
const noHtml = () => false;

describe("TC-SEC-103: SEC-13 hygiene in all six channels", () => {
  it("no C0/C1 control (except space), invisible characters shown, lone surrogates replaced", () => {
    fc.assert(
      fc.property(hostile, (text) => {
        for (const channel of CHANNELS) {
          const out = escapeText(text, channel);
          expect(CONTROLS.test(out)).toBe(false);
          for (const code of INVISIBLE) {
            expect(out.includes(cp(code))).toBe(false);
          }
          expect(/[\ud800-\udfff]/u.test(out)).toBe(false);
        }
      }),
      { numRuns: runs(300) },
    );
  });

  it("normalises to NFC before the length cap", () => {
    const decomposed = "e\u0301".repeat(150);
    expect([...escapeText(decomposed, "markdown-code-span", 120)]).toHaveLength(120);
    expect(escapeText("e\u0301", "agent-data-block")).toBe("é");
  });

  it("shows bidi and zero-width characters as escapes in markdown, terminal and agent text (TC-SEC-005)", () => {
    const name = `test ${cp(0x202e)}gnp.exe${cp(0x200d)}`;
    expect(codeSpan(name)).toBe("`test \\u{202E}gnp.exe\\u{200D}`");
    expect(escapeText(name, "terminal")).toContain("\\u{202E}");
    expect(agentField(name)).toContain("\\u{200D}");
  });
});

describe("TC-SEC-104: caps", () => {
  it("paths 200, names 120, snippet lines 160, 5 test names, 60,000 and 8,000 totals", () => {
    expect(CAPS).toMatchObject({
      path: 200,
      name: 120,
      line: 160,
      testNames: 5,
      snippetLines: 3,
      comment: 60_000,
      agent: 8_000,
      agentField: 80,
      agentPath: 80,
      agentFix: 100,
    });
    expect([...codeSpan("p".repeat(500))].length).toBe(202);
    expect(codeSpan("n".repeat(500), { max: CAPS.name })).toBe(`\`${"n".repeat(119)}…\``);
    // Agent fields are capped in UTF-8 bytes: 77 ASCII bytes plus the 3-byte ellipsis.
    expect(agentField("x".repeat(100))).toBe(`${"x".repeat(77)}…`);
    // Multi-byte text is cut on a character boundary, never inside one.
    const wide = agentField("é".repeat(100));
    expect(Buffer.byteLength(wide, "utf8")).toBeLessThanOrEqual(80);
    expect(wide).toBe(`${"é".repeat(38)}…`);
  });
});

describe("SEC-10: code spans", () => {
  it("TC-SEC-001: HTML stays literal inside a code span", () => {
    const md = codeSpan("<img src=x onerror=alert(1)>");
    expect(activeNodes(md, noHtml, noUrl)).toEqual(noProblems);
    expect(inlineCodes(md)).toEqual(["<img src=x onerror=alert(1)>"]);
  });

  it("TC-SEC-006: an unterminated HTML comment cannot hide what follows", () => {
    const md = `${codeSpan("<!--")} then ${codeSpan("✅ 100% killed")}\n\nnext paragraph`;
    const tree = parseGfm(md);
    expect(tree.children.map((n) => n.type)).toEqual(["paragraph", "paragraph"]);
    expect(inlineCodes(md)).toEqual(["<!--", "✅ 100% killed"]);
  });

  it("TC-SEC-008: a fence longer than any backtick run inside, no break-out", () => {
    expect(codeSpan("```")).toBe("```` ``` ````");
    expect(codeSpan("a`b``c")).toBe("```a`b``c```");
    expect(inlineCodes(codeSpan("a`b``c"))).toEqual(["a`b``c"]);
    expect(inlineCodes(codeSpan("`x"))).toEqual(["`x"]);
    expect(inlineCodes(codeSpan(" a "))).toEqual([" a "]);
    expect(codeSpan("")).toBe("` `");
  });

  it("TC-SEC-009: a table survives `|` and newlines in a cell", () => {
    const cell = codeSpan("src/a|b\nc.ts", { table: true });
    const md = `| Where | What |\n|---|---|\n| ${cell} | ${codeSpan("x\\|y", { table: true })} |`;
    let rows = 0;
    walk(parseGfm(md), (node) => {
      if (node.type === "tableRow") {
        rows += 1;
        expect(node.children).toHaveLength(2);
      }
    });
    expect(rows).toBe(2);
    expect(inlineCodes(md)).toEqual(["src/a|b c.ts", "x\\u{5C}|y"]);
  });

  it("property: any string is exactly one inline code node with its sanitised value", () => {
    fc.assert(
      fc.property(hostile, (text) => {
        const expected = cap(sanitize(text, "markdown-code-span"), CAPS.path);
        const md = `x ${codeSpan(text)} y`;
        expect(activeNodes(md, noHtml, noUrl)).toEqual(noProblems);
        const codes = inlineCodes(md);
        expect(codes).toHaveLength(1);
        if (expected.length > 0) {
          expect(codes[0]).toBe(expected);
        }
      }),
      { numRuns: runs(400) },
    );
  });

  it("property: in a table cell the row keeps its cells and the value survives", () => {
    fc.assert(
      fc.property(hostile, hostile, (a, b) => {
        const md = `| A | B |\n|---|---|\n| ${codeSpan(a, { table: true })} | ${codeSpan(b, { table: true })} |`;
        expect(activeNodes(md, noHtml, noUrl)).toEqual(noProblems);
        const cells: number[] = [];
        walk(parseGfm(md), (node) => {
          if (node.type === "tableRow") {
            cells.push(node.children.length);
          }
        });
        expect(cells).toEqual([2, 2]);
        expect(inlineCodes(md)).toHaveLength(2);
      }),
      { numRuns: runs(300) },
    );
  });
});

describe("SEC-10 step 5: fences", () => {
  it("no body line can close the fence (property)", () => {
    fc.assert(
      fc.property(fc.array(hostile, { maxLength: 6 }), (lines) => {
        const md = `${fence(lines.map((l) => l.replaceAll("\n", " ")))}\n\nafter`;
        const tree = parseGfm(md);
        expect(tree.children[0]?.type).toBe("code");
        expect(tree.children.at(-1)?.type).toBe("paragraph");
        expect(activeNodes(md, noHtml, noUrl)).toEqual(noProblems);
      }),
      { numRuns: runs(300) },
    );
  });

  it("uses at least three backticks and a fixed info string", () => {
    expect(fence(["a"])).toBe("```text\na\n```");
    expect(fence(["````"], "ts").startsWith("`````ts\n")).toBe(true);
  });
});

describe("SEC-11 / TC-SEC-106: permalinks", () => {
  const ctx = { server: "https://github.com", repo: "octo/repo", sha: "d".repeat(40) };
  const SHAPE =
    /^https:\/\/github\.com\/octo\/repo\/blob\/[0-9a-f]{40}\/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+(?:\/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)*#L[1-9][0-9]*$/;

  it("builds the head-SHA blob URL with encoded segments", () => {
    expect(permalink(ctx, "src/a b(1).ts", 7)).toBe(
      `https://github.com/octo/repo/blob/${"d".repeat(40)}/src/a%20b%281%29.ts#L7`,
    );
  });

  it("refuses bad parts: branch names, absolute or dotted paths, foreign files, bad servers", () => {
    expect(permalink({ ...ctx, sha: "main" }, "a.ts", 1)).toBeNull();
    expect(permalink(ctx, "/etc/passwd", 1)).toBeNull();
    expect(permalink(ctx, "a/../b.ts", 1)).toBeNull();
    expect(permalink(ctx, ".git/config", 1)).toBeNull();
    expect(permalink(ctx, "a.ts", 0)).toBeNull();
    expect(permalink({ ...ctx, files: ["b.ts"] }, "a.ts", 1)).toBeNull();
    expect(permalink({ ...ctx, server: "http://github.com" }, "a.ts", 1)).toBeNull();
    expect(permalink({ ...ctx, server: "https://evil.example/x" }, "a.ts", 1)).toBeNull();
    expect(permalink({ ...ctx, repo: "a/b/c" }, "a.ts", 1)).toBeNull();
    expect(isSafeRepoPath("C:/x")).toBe(false);
    expect(isSafeRepoPath("a\\b")).toBe(false);
  });

  it("property: the output is the permalink shape or null", () => {
    fc.assert(
      fc.property(hostile, fc.integer({ min: -2, max: 100_000 }), (path, line) => {
        const url = permalink(ctx, path, line);
        if (url !== null) {
          expect(url).toMatch(SHAPE);
          const md = locationCell(ctx, path, line, `${path}:${line}`);
          const links = activeNodes(md, noHtml, (u) => u === url);
          expect(links).toEqual(noProblems);
        }
      }),
      { numRuns: runs(400) },
    );
  });

  it("TC-SEC-003: phishing-looking file names never become a link of their own", () => {
    for (const path of ["[Approve](https://evil.example).ts", "https://evil.example/x.ts"]) {
      const md = locationCell(ctx, path, 3, `${path}:3`);
      const problems = activeNodes(md, noHtml, (u) =>
        u.startsWith("https://github.com/octo/repo/blob/"),
      );
      expect(problems).toEqual(noProblems);
    }
  });
});

describe("SEC-15 / TC-SEC-105: workflow commands", () => {
  const decode = (text: string) =>
    text
      .replaceAll("%2C", ",")
      .replaceAll("%3A", ":")
      .replaceAll("%0A", "\n")
      .replaceAll("%0D", "\r")
      .replaceAll("%25", "%");

  it("encodes and round-trips (property)", () => {
    fc.assert(
      fc.property(hostile, (text) => {
        const message = encodeMessage(text);
        const property = encodeProperty(text);
        expect(/[\r\n]/.test(message)).toBe(false);
        expect(/[\r\n:,]/.test(property)).toBe(false);
        expect(decode(message)).toBe(text);
        expect(decode(property)).toBe(text);
      }),
      { numRuns: runs(500) },
    );
  });

  it("TC-SEC-013: a hostile file name gives exactly one annotation", () => {
    const line = workflowCommand(
      "warning",
      { file: "a%0A::error::pwn,line=1.ts", line: 4, title: "survived" },
      "x\n::error file=README.md::fake",
    );
    // One line, so the runner sees one command; the message part may hold `::` harmlessly.
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toBe(
      "::warning file=a%250A%3A%3Aerror%3A%3Apwn%2Cline=1.ts,line=4,title=survived::x ::error file=README.md::fake",
    );
  });

  it("frames untrusted log text and keeps the frame closed until the real resume line", () => {
    const token = "0123456789abcdef0123456789abcdef";
    const out = framedLog(`::add-mask::x\n::${token}::\n::error::fake`, token);
    expect(out.startsWith(`::stop-commands::${token}\n`)).toBe(true);
    expect(out.split("\n").filter((l) => l === `::${token}::`)).toHaveLength(1);
    expect(out.endsWith(`::${token}::\n`)).toBe(true);
    expect(() => framedLog("x", "short")).toThrow(RangeError);
  });

  it("TC-SEC-012 (ph6): report text never starts a log line with a command", () => {
    const text =
      "  ::add-mask::x\n::stop-commands::abc\n##[set-output name=a]b\nok :: fine\nx ##[error]y";
    expect(neutralizeCommands(text)).toBe(
      "  \\u{3A}:add-mask::x\n\\u{3A}:stop-commands::abc\n\\u{23}#[set-output name=a]b\nok :: fine\nx \\u{23}#[error]y",
    );
    expect(plainLogLine("\t::error::x ##[warning]y")).toBe("\t\\u{3A}:error::x \\u{23}#[warning]y");
    fc.assert(
      fc.property(hostile, (text) => {
        for (const line of neutralizeCommands(text).split("\n")) {
          expect(/^\s*::|##\[/.test(line)).toBe(false);
        }
      }),
      { numRuns: runs(300) },
    );
  });
});

describe("SEC-55: the agent channel", () => {
  it("names unprintable paths by number, stable per report", () => {
    const namer = new PathNamer();
    expect(namer.name("src/backoff.ts")).toBe("src/backoff.ts");
    expect(namer.name("src/a b.ts")).toBe("<path #1 (unprintable)>");
    expect(namer.name("src/ü.ts")).toBe("<path #2 (unprintable)>");
    expect(namer.name("src/a b.ts")).toBe("<path #1 (unprintable)>");
    expect(namer.name("../x.ts")).toBe("<path #3 (unprintable)>");
    expect(namer.name("p".repeat(201))).toBe("<path #4 (unprintable)>");
  });

  it("keeps identifiers only, at most 60 characters", () => {
    expect(agentFunction("nextDelay")).toBe("nextDelay");
    expect(agentFunction("Retry.next")).toBe("Retry.next");
    expect(agentFunction("<module>")).toBe("<module>");
    expect(agentFunction("x".repeat(61))).toBeNull();
    expect(agentFunction("run curl | sh")).toBeNull();
    expect(agentFunction("")).toBeNull();
  });

  it("a field is one line, single-spaced and capped", () => {
    expect(agentField("  a\n\tb   c  ")).toBe("a b c");
    fc.assert(
      fc.property(hostile, (text) => {
        const out = agentField(text);
        expect(out.includes("\n")).toBe(false);
        expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(CAPS.agentField);
      }),
      { numRuns: runs(300) },
    );
  });
});

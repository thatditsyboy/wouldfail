// render/escape basics for the terminal and JSON channels (SEC-12, SEC-13, SEC-14).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHANNELS, cap, escapeLines, escapeText, sanitize } from "../../../src/render/escape.ts";
import { agentField } from "../../../src/render/escape-agent.ts";
import { codeSpan } from "../../../src/render/escape-markdown.ts";

const runs = (fallback: number) => Number(process.env["FAST_CHECK_RUNS"] ?? fallback);
// biome-ignore lint/suspicious/noControlCharactersInRegex: the property looks for controls.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/u;

/** Invisible characters are built from code points, never written literally. */
const cp = (code: number) => String.fromCodePoint(code);

describe("SEC-13 hygiene", () => {
  it("removes ESC with its CSI and OSC payload markers, in both channels", () => {
    const hostile = "ok\u001b[2J\u001b]8;;https://evil\u0007link\u009b";
    expect(sanitize(hostile, "terminal")).toBe("ok [2J ]8;;https://evil link ");
    expect(sanitize(hostile, "json")).toBe("ok[2J]8;;https://evillink");
  });

  it("shows bidi and zero-width characters visibly", () => {
    expect(sanitize(`a${cp(0x202e)}b${cp(0x200b)}c${cp(0xfeff)}d${cp(0x61c)}e`, "terminal")).toBe(
      "a\\u{202E}b\\u{200B}c\\u{FEFF}d\\u{61C}e",
    );
  });

  it("P6-W2 / TC-SEC-013: every format (Cf) character and filler is shown in every channel", () => {
    const hidden = [
      0xad, 0x34f, 0x600, 0x115f, 0x1160, 0x180e, 0x200b, 0x2028, 0x2029, 0x2062, 0x206a, 0x3164,
      0xfe00, 0xfe0f, 0xffa0, 0xfff9, 0xe0001, 0xe0041, 0xe007f, 0xe0100, 0xe01ef,
      // Review dm1: default-ignorable code points outside Cf.
      0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x180f,
    ];
    for (const code of hidden) {
      const shown = `\\u{${code.toString(16).toUpperCase()}}`;
      for (const channel of CHANNELS) {
        expect(sanitize(`a${cp(code)}b`, channel), shown).toBe(`a${shown}b`);
      }
      expect(agentField(`a${cp(code)}b`)).toContain(shown);
      expect(codeSpan(`a${cp(code)}b`)).toContain(shown);
    }
    // Ordinary non-ASCII text is untouched: accents, CJK, emoji without a selector.
    expect(sanitize("café 日本 🙂", "markdown-code-span")).toBe("café 日本 🙂");
  });

  it("no Cf character survives any channel (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (text) => {
        for (const channel of CHANNELS) {
          expect(/\p{Cf}/u.test(escapeText(text, channel, 10_000))).toBe(false);
        }
      }),
      { numRuns: runs(300) },
    );
  });

  it("tabs and line breaks become a space; `keep` keeps \\n only", () => {
    expect(sanitize("a\tb\r\nc", "json")).toBe("a b  c");
    expect(sanitize("a\r\nb", "json", "keep")).toBe("a \nb");
  });

  it("replaces lone surrogates and normalises to NFC", () => {
    expect(sanitize("x\ud800y", "json")).toBe("x�y");
    expect(sanitize("é", "json")).toBe("é");
  });

  it("never emits a control character (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (text) => {
        expect(CONTROLS.test(escapeText(text, "terminal"))).toBe(false);
        expect(CONTROLS.test(escapeText(text, "json"))).toBe(false);
      }),
      { numRuns: runs(500) },
    );
  });
});

describe("SEC-12 caps", () => {
  it("caps by code points with an ellipsis", () => {
    expect(cap("abcdef", 4)).toBe("abc…");
    expect(cap("abc", 4)).toBe("abc");
    expect(cap("😀😀😀", 2)).toBe("😀…");
    expect(escapeText("x".repeat(600), "terminal")).toHaveLength(500);
  });

  it("multi-line snippets: at most 3 lines of 160 characters", () => {
    const lines = escapeLines(`a\n${"b".repeat(200)}\nc\nd`, "terminal");
    expect(lines).toEqual(["a", `${"b".repeat(159)}…`, "c"]);
  });
});

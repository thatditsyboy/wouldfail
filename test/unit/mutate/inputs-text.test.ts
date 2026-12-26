// Small mutate helpers at their edges (Q5 floor): the seed skips files the head cannot read, and
// snippet text shows controls and bidi characters as visible escapes.
import { describe, expect, it } from "vitest";
import type { ScopedFile } from "../../../src/core/types.ts";
import { defaultSeed } from "../../../src/mutate/inputs.ts";
import { printableText } from "../../../src/mutate/line-text.ts";

const file = (path: string): ScopedFile => ({
  path,
  oldPath: null,
  role: "source",
  language: "ts",
  changedLines: 1,
  lines: [1],
  mutable: true,
});
const trees = { baseTree: () => "a".repeat(40), headTree: () => "b".repeat(40) };

describe("defaultSeed", () => {
  it("ignores a path the head cannot read, so it equals the seed without that path", () => {
    const content = new Map([["a.ts", Buffer.from("x")]]);
    const read = (paths: readonly string[]) =>
      new Map(
        paths.flatMap((p) => (content.has(p) ? [[p, content.get(p) as Buffer] as const] : [])),
      );
    expect(defaultSeed([file("a.ts"), file("gone.ts")], read, trees)).toBe(
      defaultSeed([file("a.ts")], read, trees),
    );
  });
});

describe("printableText", () => {
  it("tab to space, C0 as \\x, wider controls as \\u{}", () => {
    expect(printableText("a\tb\u0001c")).toBe("a b\\x01c");
    expect(printableText(`x${String.fromCodePoint(0x202e)}y`)).toBe("x\\u{202e}y");
  });
});

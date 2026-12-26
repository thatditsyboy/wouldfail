/** R-WD8 importer search (coordinator ruling on the cap): a cut-short search is never silent. */
import { describe, expect, it } from "vitest";
import type { DiffFile } from "../../../src/core/types.ts";
import { type ContentSource, classify, MAX_IMPORTER_READS } from "../../../src/scope/classify.ts";

const file = (path: string): DiffFile => ({
  path,
  oldPath: null,
  status: "modified",
  mode: "100644",
  binary: false,
  changedLines: [1],
  untracked: false,
  invalidPath: false,
});

function content(mentions: string[]): ContentSource {
  const text = (p: string) =>
    Buffer.from(p.startsWith("src/") ? "export const X = 1;\n" : "export const H = 2;\n");
  return {
    read: (paths) => new Map(paths.map((p) => [p, text(p)])),
    readBase: (paths) => new Map(paths.map((p) => [p, text(p)])),
    baseSourceDirs: () => new Set(),
    attributes: () => ({ base: new Map(), head: new Map() }),
    mentioning: () => mentions,
  };
}

describe("importer search cap", () => {
  const options = { testPatterns: null, include: ["**"], exclude: [] };
  it("over the cap: a T08 warn names each changed file it could not clear (PE-6)", () => {
    const many = Array.from({ length: MAX_IMPORTER_READS + 1 }, (_, i) => `src/m${i}.ts`);
    const result = classify([file("test/helpers/h.test.ts")], options, content(many));
    const warn = result.findings.find((f) => f.file === "test/helpers/h.test.ts");
    expect(warn?.severity).toBe("warn");
    expect(warn?.message).toContain(String(MAX_IMPORTER_READS));
    expect(result.moves).toEqual([]);
  });
  it("under the cap with no importer: no notice", () => {
    const result = classify([file("test/helpers/h.test.ts")], options, content(["src/m0.ts"]));
    expect(result.moves).toEqual([]);
    expect(result.findings).toEqual([]);
  });
});

// P7-21: where a seed-cap finding says the change added its files.
import { describe, expect, it } from "vitest";
import { addedPlace } from "../../../src/runners/engine-setup.ts";

describe("addedPlace (P7-21)", () => {
  it("the deepest directory that holds every added file", () => {
    expect(addedPlace(["a/b/c/1.txt", "a/b/c/d/2.txt"], ["a/b/c/1.txt", "a/b/c/d/2.txt"])).toEqual({
      dir: "a/b/c",
      count: 2,
    });
  });

  it("at the root, the top-level directory with the most added files", () => {
    const added = ["gen/1", "gen/2", "gen/3", "docs/a", "x.txt"];
    expect(addedPlace(added, added)).toEqual({ dir: "gen", count: 3 });
  });

  it("only files the copy holds count; all at the root is the root with the count", () => {
    expect(addedPlace(["a.txt", "b.txt", "gone/c"], ["a.txt", "b.txt"])).toEqual({
      dir: ".",
      count: 2,
    });
    expect(addedPlace([], [])).toBeNull();
  });
});

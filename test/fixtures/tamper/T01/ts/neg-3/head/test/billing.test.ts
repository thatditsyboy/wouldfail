import { describe, expect, it, test } from "vitest";
import { applyLimit } from "../src/billing";

describe("limits", () => {
  it("caps", () => {
    expect(applyLimit(5, 3)).toBe(3);
    const s = `it.skip("x")`;
    expect(s).toContain("skip");
  });

  test("passes", () => {
    expect(applyLimit(2, 3)).toBe(2);
  });
});

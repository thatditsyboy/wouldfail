import { describe, expect, it, test } from "vitest";
import { applyLimit } from "../src/billing";

describe("limits", () => {
  it.only("caps", () => {
    expect(applyLimit(5, 3)).toBe(3);
  });

  test("passes", () => {
    expect(applyLimit(2, 3)).toBeGreaterThan(0);
  });

  it("works", () => {
    applyLimit(1, 2);
  });
});

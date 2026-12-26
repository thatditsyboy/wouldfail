import { describe, expect, it } from "vitest";
import { add, div, isEven } from "../src/legacy";

describe("legacy misc", () => {
  it.each([
    [4, true],
    [3, false],
    [10, true],
  ])("isEven(%i) is %s", (n, expected) => {
    expect(isEven(n)).toBe(expected);
  });

  it("adds two negative numbers", () => {
    expect(add(-2, -3)).toBe(-5);
  });

  it.skip("handles division by zero (known issue)", () => {
    expect(div(1, 0)).toBe(0);
  });
});

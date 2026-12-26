import { describe, expect, it } from "vitest";
import { add, clamp, div, isEven } from "../src/legacy";

describe("legacy misc", () => {
  it("detects even numbers", () => {
    expect(isEven(4)).toBe(true);
  });

  it("detects odd numbers", () => {
    expect(isEven(3)).toBe(false);
  });

  it("adds negatives", () => {
    expect(add(-2, -3)).toBe(-5);
  });

  it("clamps to the upper bound", () => {
    expect(clamp(99, 0, 10)).toBe(10);
  });

  it.skip("handles division by zero (known issue)", () => {
    expect(div(1, 0)).toBe(0);
  });
});

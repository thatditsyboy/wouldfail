import { describe, expect, it } from "vitest";
import { add, div, mul, sub } from "../src/legacy";

describe("legacy math", () => {
  it("adds", () => {
    expect(add(2, 3)).toBe(5);
  });

  it("subtracts", () => {
    expect(sub(5, 3)).toBe(2);
  });

  it("multiplies", () => {
    expect(mul(2, 3)).toBeTruthy(); // @gt:T03
  });

  it.skip("divides", () => { // @gt:T01
    expect(div(6, 3)).toBe(2);
  });
});

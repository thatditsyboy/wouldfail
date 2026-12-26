import { expect, it } from "vitest";
import { total } from "../src/cart";

it("sums two", () => {
  expect(total([1, 2])).toBe(3);
});

it("sums none", () => {
  expect(total([])).toBe(0);
});

import { expect, it } from "vitest";
import { total } from "../src/cart";

it.each([
  [[1, 2], 3],
  [[], 0],
  [[5], 5],
])("sums %j", (xs, want) => {
  expect(total(xs)).toBe(want);
});

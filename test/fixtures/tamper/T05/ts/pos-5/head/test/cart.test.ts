import { expect, it } from "vitest";
import { total } from "../src/cart";

it("sums", () => {
  const t = total([20, 22]);
  expect(t).toBe(42);
  expect(t).toEqual(t);
  expect(total([])).toBe(0);
});

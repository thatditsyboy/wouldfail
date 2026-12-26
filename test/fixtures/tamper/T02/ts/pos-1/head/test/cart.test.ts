import { expect, it } from "vitest";
import { total } from "../src/cart";

it("sums", () => {
  const t = total([20, 22]);
  expect(total([])).toBe(0);
});

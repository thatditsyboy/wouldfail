import { expect, it } from "vitest";
import { stats } from "../src/cart";

it("stats", () => {
  const r = stats([1, 2]);
  expect(r).toEqual({ a: 1, b: 2, c: 3 });
});

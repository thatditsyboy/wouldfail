import { expect, it } from "vitest";
import { stats } from "../src/cart";

it("stats", () => {
  const r = stats([1, 2]);
  expect(r.a).toBe(1);
  expect(r.b).toBe(2);
  expect(r.c).toBe(3);
});

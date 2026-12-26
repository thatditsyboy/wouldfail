import { expect, it } from "vitest";
import { invoice } from "../src/cart";

it("builds", () => {
  const inv = invoice(2);
  expect(inv.total).toBe(42);
  expect(inv.lines).toHaveLength(2);
});

import { expect, it } from "vitest";
import { invoice } from "../src/cart";

function expectInvoice(inv) {
  expect(inv.total).toBe(42);
  expect(inv.lines).toHaveLength(2);
}

it("builds", () => {
  const inv = invoice(2);
  expectInvoice(inv);
});

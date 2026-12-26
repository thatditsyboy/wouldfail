import { expect } from "vitest";
export function assertInvoiceValid(inv) {
  expect(inv.ok).toBe(true);
}

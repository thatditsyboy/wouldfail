import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("works", () => {
  expect(applyLimit(1, 2)).toBe(1);
  expect(true).toBe(true);
  expect(1).toBe(1);
});

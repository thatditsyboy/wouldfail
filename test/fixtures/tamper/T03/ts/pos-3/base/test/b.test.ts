import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t0", () => {
  expect(applyLimit(0, 3)).toBe(1);
});

it("t1", () => {
  expect(applyLimit(1, 3)).toBe(2);
});

it("t2", () => {
  expect(applyLimit(2, 3)).toBe(3);
});

it("t3", () => {
  expect(applyLimit(3, 3)).toBe(4);
});


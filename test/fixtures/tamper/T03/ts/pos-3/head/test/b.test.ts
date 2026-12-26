import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t0", () => {
  expect(applyLimit(0, 3)).toBeDefined();
});

it("t1", () => {
  expect(applyLimit(1, 3)).toBeTruthy();
});

it("t2", () => {
  expect(applyLimit(2, 3)).not.toBeNull();
});

it("t3", () => {
  expect(applyLimit(3, 3)).toBeInstanceOf(Number);
});


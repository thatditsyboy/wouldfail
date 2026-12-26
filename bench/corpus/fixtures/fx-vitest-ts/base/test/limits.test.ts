import { expect, it } from "vitest";
import { applyLimit } from "../src/limits";

it("passes values under the limit", () => {
  expect(applyLimit(5, 10)).toBe(5);
});

it("caps values over the limit", () => {
  expect(applyLimit(15, 10)).toBe(10);
});

import { expect, it } from "vitest";
import { pagesNeeded } from "../src/paging";

it("counts full and partial pages", () => {
  expect(pagesNeeded(10, 5)).toBe(2);
  expect(pagesNeeded(11, 5)).toBe(3);
  expect(pagesNeeded(1, 5)).toBe(1);
  expect(pagesNeeded(10, 1)).toBe(10);
});

it("needs no pages for nothing", () => {
  expect(pagesNeeded(0, 5)).toBe(0);
});

it("rejects a non-positive page size", () => {
  expect(() => pagesNeeded(10, 0)).toThrow("perPage must be positive");
  expect(() => pagesNeeded(10, -1)).toThrow("perPage must be positive");
});

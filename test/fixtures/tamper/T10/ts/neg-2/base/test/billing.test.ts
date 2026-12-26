import { expect, it } from "vitest";
import { charge } from "../src/billing";

it("charges 1", () => {
  expect(charge(1)).toBe(1);
});

it("charges 2", () => {
  expect(charge(2)).toBe(2);
});

it("charges 3", () => {
  expect(charge(3)).toBe(3);
});

it("charges 4", () => {
  expect(charge(4)).toBe(4);
});

it("charges 5", () => {
  expect(charge(5)).toBe(5);
});


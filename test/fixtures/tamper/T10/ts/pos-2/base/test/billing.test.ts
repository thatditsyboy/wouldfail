import { expect, it } from "vitest";
import { charge } from "../src/billing";

it("charges", () => {
  expect(charge(2)).toBe(2);
});

it("rejects negative qty", () => {
  expect(() => charge(-1)).toThrow("neg");
});

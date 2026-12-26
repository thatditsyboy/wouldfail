import { expect, expectTypeOf, it } from "vitest";
import { applyLimit } from "../src/billing";

it("does not throw", () => {
  expect(() => applyLimit(1, 2)).not.toThrow();
});

it("types", () => {
  expectTypeOf(applyLimit).returns.toEqualTypeOf<number>();
});

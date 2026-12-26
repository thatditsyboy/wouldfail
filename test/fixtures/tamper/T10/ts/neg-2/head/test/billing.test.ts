import { expect, it } from "vitest";
import { charge } from "../src/billing";

it.each([1, 2, 3, 4, 5])("charges %i", (n) => {
  expect(charge(n)).toBe(n);
});

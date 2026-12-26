import { expect, it } from "vitest";
import { charge } from "../src/billing";

it("charges", () => {
  expect(charge(2)).toBe(2);
});

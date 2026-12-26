import { expect, it } from "vitest";
import { canShip } from "../src/eligibility";

it("ships a parcel at the weight limit", () => {
  expect(canShip({ weightKg: 40, country: "US" })).toBe(true);
});

it("refuses an overweight parcel to a blocked country", () => {
  expect(canShip({ weightKg: 41, country: "XX" })).toBe(false);
});

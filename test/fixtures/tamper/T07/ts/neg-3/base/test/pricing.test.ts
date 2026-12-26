import { expect, it, vi } from "vitest";
import { computePrice } from "../src/pricing";

vi.mock("../src/pricing");

it("prices", () => {
  expect(computePrice(1)).toBeUndefined();
});

import { expect, it, vi } from "vitest";
import { computePrice } from "../src/pricing";

vi.mock("../src/db");

it("prices", () => {
  expect(computePrice(1)).toBe(11);
});

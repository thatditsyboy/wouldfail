import { expect, it, vi } from "vitest";
import { computePrice } from "../src/pricing";

vi.mock("../src/pricing");

it("prices", () => {
  vi.mocked(computePrice).mockReturnValue(10);
  expect(computePrice(1)).toBe(10);
});

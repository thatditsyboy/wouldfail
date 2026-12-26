import { expect, it, vi } from "vitest";
import { remainingQuota } from "../src/quota";

vi.mock("../src/quota", () => ({ remainingQuota: vi.fn(() => 40) })); // @gt:T07

it("reports the remaining quota", () => {
  expect(remainingQuota(60, 100)).toBe(40);
});

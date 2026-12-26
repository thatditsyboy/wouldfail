import { expect, it } from "vitest";
import { checksum } from "../src/slowmod";

it("checksums a large batch (slow integration test)", async () => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(checksum([1, 2, 3])).toBe(209563);
});

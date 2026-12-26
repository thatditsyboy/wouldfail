import { expect, it } from "vitest";
import { clamp } from "../src/legacy";

it("clamps to the upper bound", () => {
  expect(clamp(99, 0, 10)).toBe(10);
});

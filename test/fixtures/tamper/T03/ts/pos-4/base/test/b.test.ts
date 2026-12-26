import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("x", () => {
  expect(() => applyLimit(-1, 3)).toThrow(RangeError);
});

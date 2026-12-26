import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("x", () => {
  expect(applyLimit(5, 3)).toBeGreaterThan(0);
});

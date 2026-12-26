import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("same as cap", () => {
  const a = applyLimit(5, 3);
  const b = 3;
  expect(a).toBe(b);
});

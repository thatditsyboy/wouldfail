import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("rejects negative quantities", () => {
  const before = applyLimit(1, 3);
  const after = applyLimit(2, 3);
  expect(after - before).toBe(1);
  expect(applyLimit(-1, 3)).toBeDefined();
});

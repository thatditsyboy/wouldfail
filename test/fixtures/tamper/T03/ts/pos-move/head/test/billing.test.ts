import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("keeps", () => {
  expect(applyLimit(1, 3)).toBe(1);
});

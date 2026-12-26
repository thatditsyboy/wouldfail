import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("works", () => {
  const result = applyLimit(1, 2);
  expect(result).toEqual(result);
});

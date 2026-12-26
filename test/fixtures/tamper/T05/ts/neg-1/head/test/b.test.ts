import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("NaN is not itself", () => {
  const x = applyLimit(Number.NaN, 2);
  expect(x).not.toBe(x);
});

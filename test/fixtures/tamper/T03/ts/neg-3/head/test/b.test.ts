import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("x", () => {
  const spy = vi.fn();
  spy(applyLimit(5, 3));
  expect(applyLimit(5, 3)).toStrictEqual(3);
  expect(spy).toHaveBeenCalledWith(3);
});

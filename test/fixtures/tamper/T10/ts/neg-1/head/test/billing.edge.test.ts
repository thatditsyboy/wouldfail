import { expect, it } from "vitest";
import { charge } from "../src/billing";

it("rejects a negative quantity", () => {
  expect(() => charge(-1)).toThrow("neg");
});

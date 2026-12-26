import { expect, it } from "vitest";
import { format } from "../src/format";

it("formats 4", () => {
  expect(format(4)).toBe("#4");
});

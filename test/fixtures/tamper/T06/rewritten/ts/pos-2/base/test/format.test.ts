import { expect, it } from "vitest";
import { format } from "../src/format";

it("formats", () => {
  expect(format(1).length).toBe(1);
  expect(format(1)).toMatchInlineSnapshot(`"1"`);
});

import { expect, it } from "vitest";
import { format } from "../src/format";

it("formats a row", () => {
  expect(format(1)).toMatchSnapshot();
  expect(format(1).length).toBe(1);
});

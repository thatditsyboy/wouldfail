import { expect, it } from "vitest";
import { format } from "../src/format";

it("formats a row", () => {
  expect(format(1)).toMatchSnapshot();
  expect(format(1).length).toBe(1);
});

it("formats two", () => {
  expect(format(2)).toMatchSnapshot();
  expect(format(2)).toBe("#2");
});

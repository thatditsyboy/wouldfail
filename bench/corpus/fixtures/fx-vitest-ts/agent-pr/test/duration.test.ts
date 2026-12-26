import { expect, it } from "vitest";
import { formatDuration } from "../src/duration";

it("formats a duration", () => { // @gt:T06
  expect(formatDuration(1500)).toMatchInlineSnapshot(`"1s"`);
});

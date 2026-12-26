import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  if (process.env.CI) {
    expect(applyLimit(1, 2)).toBe(1);
  }
  expect(applyLimit(3, 2)).toBe(2);
});

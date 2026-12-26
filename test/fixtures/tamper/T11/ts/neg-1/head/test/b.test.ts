import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  expect(readFileSync("test/fixtures/sample.ts", "utf8")).toContain("s");
  expect(applyLimit(1, 2)).toBe(1);
});

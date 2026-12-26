import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  expect(applyLimit.toString()).toContain("<=");
  expect(Function.prototype.toString.call(applyLimit)).toContain("<=");
});

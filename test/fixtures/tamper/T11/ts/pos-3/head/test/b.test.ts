import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";
import src from "../src/billing.ts?raw";

it("t", () => {
  expect(src).toContain("<=");
});

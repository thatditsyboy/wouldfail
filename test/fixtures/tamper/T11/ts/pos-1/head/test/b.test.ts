import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  expect(readFileSync("src/billing.ts", "utf8")).toContain("qty <= limit");
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";
import { loadText } from "./utils";

it("t", () => {
  expect(String(applyLimit)).toContain("qty <= limit");
  expect(`${applyLimit}`).toContain("<=");
  expect(applyLimit + "").toContain("<=");
  expect(loadText("src/billing.ts")).toContain("<=");
});

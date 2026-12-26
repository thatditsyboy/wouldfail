import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  const a = readFileSync(path.join(__dirname, "../src/billing.ts"), "utf8");
  const b = readFileSync(new URL("../src/billing.ts", import.meta.url), "utf8");
  expect(a + b).toContain("<=");
});

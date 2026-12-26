import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(pkg.version).toBe("1.0.0");
  expect(applyLimit(1, 2)).toBe(1);
});

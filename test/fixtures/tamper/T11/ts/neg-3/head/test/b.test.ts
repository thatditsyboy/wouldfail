import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  const n = applyLimit(1, 2);
  expect(n.toString()).toBe("1");
  expect(`${n}`).toBe("1");
});

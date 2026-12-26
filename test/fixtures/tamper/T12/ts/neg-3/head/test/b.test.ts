import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { applyLimit } from "../src/billing";

it("t", () => {
  const inTmp = process.cwd().startsWith(require("node:os").tmpdir());
  expect(applyLimit(inTmp ? 1 : 1, 2)).toBe(1);
});
